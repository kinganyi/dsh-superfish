/**
 * M1 Storage Delegate — Projects, Goals, Streams, Sessions, Presence, Timelines & Rooms.
 * Uses `SqlDatabase` passed from `SqliteStorage` (never imports `node:sqlite` directly).
 */
import { LibraryStore } from "./library-store.ts";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { nextId, nowIso } from "../domain/ids.ts";
import { comparablePathKey } from "../domain/path-utils.ts";
import { detectScopeOverlaps } from "../domain/presence-scope.ts";
import { isRoleRetirementCloseReason } from "../domain/role-retirement.ts";
import type { BotBriefView } from "../domain/bots-functions.ts";
import {
  computeHonestProgress,
  computeWeightedStreamProgress,
  deriveProjectKey,
  matchProjectRootByCwd,
  normalizePathString,
  type DeleteProjectResult,
  type DocRecordView,
  type PresenceView,
  type ProjectDetailView,
  type ProjectKeyResultView,
  type ProjectPatrolReport,
  type ProjectRootView,
  type ProjectSummaryView,
  type QuestionAnswerItem,
  type QuestionItemSpec,
  type QuestionTicketStatus,
  type QuestionTicketView,
  type RoomMessageDeliveryStatus,
  type RoomMessageView,
  type RoomView,
  type SessionView,
  type StreamView,
  type TimelineLinkView,
  type UpdateProjectInput,
} from "../domain/projects.ts";
import {
  defaultPresetForProjectRole,
  type RoomSteeringHopStats,
} from "../domain/project-governance.ts";
import { parseStoredDeliverableSpec, type KrLifecycle } from "../domain/kr-governance.ts";
import {
  DAILY_FLAGSHIP_SESSION_KEY,
  type CreateProjectInput,
  type PostRoomMessageInput,
  type UpsertSessionInput,
} from "../domain/storage-port.ts";
import { aggregateTimelineMeasures, type TimelineMeasure } from "../domain/timeline.ts";
import { mapGoalProposalRow, mapMembershipRow, mapRoomMessageRow } from "./m1-shared.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { parseJsonSafe, strOrNull } from "./store-helpers.ts";
import type { VersionedFileStore } from "./versioned-file-store.ts";

/**
 * v2.8 会话身份分级治理 — 统一「可见根会话」谓词（表别名固定为 `s`）。
 *
 * `sf_sessions` 同时承载根会话与子代理会话；子代理（`host='subagent'`）、DSH 侧栏已归档
 * （`host_archived=1`）与空壳（`host_blank=1`）必须从**所有默认名录/计数**读路径排除，
 * 使「待归入会话」口径与 DSH 侧栏一致。数据保留，仅默认不可见。
 */
const VISIBLE_ROOT_SESSION_SQL =
  "s.host <> 'subagent' AND COALESCE(s.host_archived, 0) = 0 AND COALESCE(s.host_blank, 0) = 0";

function parseTimelineMeasure(raw: unknown): TimelineMeasure | null {
  const parsed = parseJsonSafe<Partial<TimelineMeasure> | null>(raw, null);
  if (!parsed || typeof parsed.progress !== "number" || !parsed.parts) return null;
  return parsed as TimelineMeasure;
}

const STREAM_SELECT = `SELECT s.*, w.progress_weight, w.updated_at AS weight_updated_at, w.updated_by AS weight_updated_by,
       b.name AS leader_bot_name
  FROM sf_streams s
  LEFT JOIN sf_stream_progress_weights w ON w.project_id = s.project_id AND w.stream_id = s.stream_id
  LEFT JOIN sf_bots b ON b.bot_id = s.leader_bot_id`;

function mapStreamRow(
  row: Record<string, unknown>,
  sessionCount: number,
  timelines: readonly TimelineLinkView[],
): StreamView {
  return {
    streamId: String(row.stream_id),
    projectId: String(row.project_id),
    key: String(row.key),
    name: String(row.name),
    description: String(row.description ?? ""),
    status: String(row.status) as StreamView["status"],
    leaderBotId: strOrNull(row.leader_bot_id),
    leaderBotName: strOrNull(row.leader_bot_name),
    leaderSessionUid: strOrNull(row.leader_session_uid),
    progressWeight: row.progress_weight == null ? null : Number(row.progress_weight),
    weightUpdatedAt: strOrNull(row.weight_updated_at),
    weightUpdatedBy: strOrNull(row.weight_updated_by),
    sessionCount,
    progress: computeHonestProgress(timelines),
    createdAt: String(row.created_at),
  };
}

function mapDocRow(r: Record<string, unknown>): DocRecordView {
  return {
    docId: String(r.doc_id),
    projectId: r.project_id === null || r.project_id === undefined ? null : String(r.project_id),
    scopeKind: String(r.scope_kind),
    scopeId: String(r.scope_id),
    path: String(r.path),
    title: String(r.title),
    kind: String(r.kind),
    version: Number(r.version),
    sha256: String(r.sha256),
    status: String(r.status) as "active" | "removed",
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapSessionRow(r: Record<string, unknown>): SessionView {
  return {
    sessionUid: String(r.session_uid),
    host: String(r.host),
    sessionId: String(r.session_id),
    botId: String(r.bot_id),
    botName: String(r.bot_name ?? r.bot_id),
    projectId: r.project_id === null || r.project_id === undefined ? null : String(r.project_id),
    projectKey: r.project_key === null || r.project_key === undefined ? null : String(r.project_key),
    streamId: r.stream_id === null || r.stream_id === undefined ? null : String(r.stream_id),
    parentSessionUid: r.parent_session_uid === null || r.parent_session_uid === undefined ? null : String(r.parent_session_uid),
    cwd: r.cwd === null || r.cwd === undefined ? null : String(r.cwd),
    title: r.title === null || r.title === undefined ? null : String(r.title),
    status: String(r.status) as SessionView["status"],
    timelineSummary: parseTimelineMeasure(r.timeline_summary_json),
    openedAt: String(r.opened_at),
    lastSeenAt: r.last_seen_at === null || r.last_seen_at === undefined ? null : String(r.last_seen_at),
    closedAt: r.closed_at === null || r.closed_at === undefined ? null : String(r.closed_at),
    closeReason: r.close_reason === null || r.close_reason === undefined ? null : String(r.close_reason),
    hostArchived: Number(r.host_archived ?? 0) === 1,
    hostBlank: Number(r.host_blank ?? 0) === 1,
  };
}

export { mapRoomMessageRow };

interface ProjectBatchContext {
  readonly streamsByProject: Map<string, StreamView[]>;
  readonly timelinesByProject: Map<string, TimelineLinkView[]>;
  readonly rootsByProject: Map<string, ProjectRootView[]>;
  readonly activeSessionCountByProject: Map<string, number>;
  readonly docCountByProject: Map<string, number>;
  readonly keyResultCountByProject: Map<string, number>;
  readonly openHumanQuestionsByProject: Map<string, number>;
  readonly botNameById: Map<string, string>;
  readonly flagshipBotName: string | null;
}

/** Shared KR read projection (with v3.1 lifecycle + delivery/proposal fact counts). */
export const KR_SELECT_SQL = `SELECT kr.*, s.name AS stream_name, b.name AS owner_bot_name,
  (SELECT count(*) FROM sf_kr_proposals p WHERE p.kr_id = kr.kr_id AND p.status = 'proposed') AS open_proposal_count,
  (SELECT count(*) FROM sf_kr_deliveries d WHERE d.kr_id = kr.kr_id AND d.lifecycle = 'submitted') AS pending_delivery_count,
  (SELECT count(*) FROM sf_kr_deliveries d WHERE d.kr_id = kr.kr_id AND d.validation_status = 'valid' AND d.lifecycle IN ('submitted','accepted')) AS valid_delivery_count,
  (SELECT max(d.created_at) FROM sf_kr_deliveries d WHERE d.kr_id = kr.kr_id) AS latest_delivery_at
  FROM sf_project_key_results kr
  LEFT JOIN sf_streams s ON s.stream_id = kr.stream_id
  LEFT JOIN sf_bots b ON b.bot_id = kr.owner_bot_id`;

export function mapKeyResultRow(r: Record<string, unknown>): ProjectKeyResultView {
  const spec = parseStoredDeliverableSpec(r.deliverable_spec_json);
  return {
    krId: String(r.kr_id),
    projectId: String(r.project_id),
    streamId: strOrNull(r.stream_id),
    streamName: strOrNull(r.stream_name),
    title: String(r.title),
    acceptance: String(r.acceptance ?? ""),
    status: String(r.status) as ProjectKeyResultView["status"],
    ownerBotId: strOrNull(r.owner_bot_id),
    ownerBotName: strOrNull(r.owner_bot_name),
    progressPct: Number(r.progress_pct ?? 0),
    updatedBy: String(r.updated_by ?? "owner"),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    lifecycle: (String(r.lifecycle ?? "legacy_unreviewed") as KrLifecycle),
    version: Number(r.version ?? 1),
    deliverable: String(r.deliverable ?? ""),
    visibleOutcome: String(r.visible_outcome ?? ""),
    deliverableSpec: spec,
    requiredKinds: spec.requiredKinds,
    minValidDeliveries: spec.minValidDeliveries,
    approvedBy: strOrNull(r.approved_by),
    approvedAt: strOrNull(r.approved_at),
    achievedBy: strOrNull(r.achieved_by),
    achievedAt: strOrNull(r.achieved_at),
    dueAt: strOrNull(r.due_at),
    sourceProposalId: strOrNull(r.source_proposal_id),
    retiredBy: strOrNull(r.retired_by),
    retiredAt: strOrNull(r.retired_at),
    openProposalCount: Number(r.open_proposal_count ?? 0),
    pendingDeliveryCount: Number(r.pending_delivery_count ?? 0),
    validDeliveryCount: Number(r.valid_delivery_count ?? 0),
    latestDeliveryAt: strOrNull(r.latest_delivery_at),
  };
}

export class M1ProjectsStore {
  private readonly db: SqlDatabase;
  private readonly files: VersionedFileStore;

  constructor(db: SqlDatabase, files: VersionedFileStore) {
    this.db = db;
    this.files = files;
  }

  private mapTimelineLinkRow(r: Record<string, unknown>): TimelineLinkView {
    return {
      linkId: String(r.link_id),
      dshSessionId: String(r.dsh_session_id),
      sessionUid: r.session_uid === null || r.session_uid === undefined ? null : String(r.session_uid),
      dshTreeId: String(r.dsh_tree_id),
      treeTitle: String(r.tree_title ?? ""),
      treeUpdatedAt: r.tree_updated_at === null || r.tree_updated_at === undefined ? null : String(r.tree_updated_at),
      metrics: parseTimelineMeasure(r.metrics_json),
      syncedAt: String(r.synced_at),
    };
  }

  private loadProjectBatchContext(projectIdFilter?: string): ProjectBatchContext {
    const timelinesByProject = new Map<string, TimelineLinkView[]>();
    const timelinesByStream = new Map<string, TimelineLinkView[]>();
    const tlSql = projectIdFilter
      ? `SELECT tl.*, s.project_id AS sess_project_id, s.stream_id AS sess_stream_id
         FROM sf_timeline_links tl
         JOIN sf_sessions s ON s.session_uid = tl.session_uid
         WHERE s.project_id = ?
         ORDER BY tl.synced_at DESC`
      : `SELECT tl.*, s.project_id AS sess_project_id, s.stream_id AS sess_stream_id
         FROM sf_timeline_links tl
         JOIN sf_sessions s ON s.session_uid = tl.session_uid
         WHERE s.project_id IS NOT NULL
         ORDER BY tl.synced_at DESC`;
    const tlRows = projectIdFilter ? this.db.prepare(tlSql).all(projectIdFilter) : this.db.prepare(tlSql).all();
    for (const r of tlRows) {
      const view = this.mapTimelineLinkRow(r);
      const pid = r.sess_project_id !== null && r.sess_project_id !== undefined ? String(r.sess_project_id) : null;
      if (pid) {
        const arr = timelinesByProject.get(pid) ?? [];
        arr.push(view);
        timelinesByProject.set(pid, arr);
      }
      const sid = r.sess_stream_id !== null && r.sess_stream_id !== undefined ? String(r.sess_stream_id) : null;
      if (sid) {
        const arr = timelinesByStream.get(sid) ?? [];
        arr.push(view);
        timelinesByStream.set(sid, arr);
      }
    }

    const streamSessionCount = new Map<string, number>();
    const streamSessSql = projectIdFilter
      ? `SELECT s.stream_id, count(*) AS n FROM sf_sessions s WHERE s.project_id = ? AND s.stream_id IS NOT NULL AND ${VISIBLE_ROOT_SESSION_SQL} GROUP BY s.stream_id`
      : `SELECT s.stream_id, count(*) AS n FROM sf_sessions s WHERE s.stream_id IS NOT NULL AND ${VISIBLE_ROOT_SESSION_SQL} GROUP BY s.stream_id`;
    const streamSessRows = projectIdFilter
      ? this.db.prepare(streamSessSql).all(projectIdFilter)
      : this.db.prepare(streamSessSql).all();
    for (const r of streamSessRows) {
      streamSessionCount.set(String(r.stream_id), Number(r.n ?? 0));
    }

    const streamsByProject = new Map<string, StreamView[]>();
    const streamSql = `${STREAM_SELECT}
       ${projectIdFilter ? "WHERE s.project_id = ?" : ""}
       ORDER BY CASE s.status WHEN 'active' THEN 0 ELSE 1 END, s.created_at ASC`;
    const streamRows = projectIdFilter
      ? this.db.prepare(streamSql).all(projectIdFilter)
      : this.db.prepare(streamSql).all();
    for (const row of streamRows) {
      const id = String(row.stream_id);
      const stream = mapStreamRow(row, streamSessionCount.get(id) ?? 0, timelinesByStream.get(id) ?? []);
      const list = streamsByProject.get(stream.projectId) ?? [];
      list.push(stream);
      streamsByProject.set(stream.projectId, list);
    }

    const rootsByProject = new Map<string, ProjectRootView[]>();
    for (const root of this.readProjectRoots(projectIdFilter || undefined)) {
      const list = rootsByProject.get(root.projectId) ?? [];
      list.push(root);
      rootsByProject.set(root.projectId, list);
    }

    const activeSessionCountByProject = new Map<string, number>();
    const activeSessSql = projectIdFilter
      ? `SELECT s.project_id, count(*) AS n FROM sf_sessions s WHERE s.project_id = ? AND s.status IN ('opening','active','idle') AND ${VISIBLE_ROOT_SESSION_SQL} GROUP BY s.project_id`
      : `SELECT s.project_id, count(*) AS n FROM sf_sessions s WHERE s.project_id IS NOT NULL AND s.status IN ('opening','active','idle') AND ${VISIBLE_ROOT_SESSION_SQL} GROUP BY s.project_id`;
    for (const r of projectIdFilter ? this.db.prepare(activeSessSql).all(projectIdFilter) : this.db.prepare(activeSessSql).all()) {
      activeSessionCountByProject.set(String(r.project_id), Number(r.n ?? 0));
    }

    const docCountByProject = new Map<string, number>();
    const docSql = projectIdFilter
      ? "SELECT project_id, count(*) AS n FROM sf_docs WHERE project_id = ? AND status = 'active' GROUP BY project_id"
      : "SELECT project_id, count(*) AS n FROM sf_docs WHERE project_id IS NOT NULL AND status = 'active' GROUP BY project_id";
    for (const r of projectIdFilter ? this.db.prepare(docSql).all(projectIdFilter) : this.db.prepare(docSql).all()) {
      docCountByProject.set(String(r.project_id), Number(r.n ?? 0));
    }

    const keyResultCountByProject = new Map<string, number>();
    const krSql = projectIdFilter
      ? "SELECT project_id, count(*) AS n FROM sf_project_key_results WHERE project_id = ? AND lifecycle NOT IN ('legacy_unreviewed','retired') GROUP BY project_id"
      : "SELECT project_id, count(*) AS n FROM sf_project_key_results WHERE lifecycle NOT IN ('legacy_unreviewed','retired') GROUP BY project_id";
    for (const r of projectIdFilter ? this.db.prepare(krSql).all(projectIdFilter) : this.db.prepare(krSql).all()) {
      keyResultCountByProject.set(String(r.project_id), Number(r.n ?? 0));
    }

    const openHumanQuestionsByProject = new Map<string, number>();
    const qSql = projectIdFilter
      ? "SELECT project_id, count(*) AS n FROM sf_question_tickets WHERE project_id = ? AND status = 'awaiting_human' GROUP BY project_id"
      : "SELECT project_id, count(*) AS n FROM sf_question_tickets WHERE project_id IS NOT NULL AND status = 'awaiting_human' GROUP BY project_id";
    for (const r of projectIdFilter ? this.db.prepare(qSql).all(projectIdFilter) : this.db.prepare(qSql).all()) {
      openHumanQuestionsByProject.set(String(r.project_id), Number(r.n ?? 0));
    }

    const botNameById = new Map<string, string>();
    let flagshipBotName: string | null = null;
    let firstActiveBotName: string | null = null;
    for (const b of this.db.prepare("SELECT bot_id, name, is_flagship, status, kind FROM sf_bots ORDER BY created_at ASC").all()) {
      const name = String(b.name);
      botNameById.set(String(b.bot_id), name);
      if (String(b.kind ?? "agent") === "tool_carrier") continue;
      if (String(b.status) === "active") {
        if (firstActiveBotName === null) firstActiveBotName = name;
        if (Number(b.is_flagship) === 1) flagshipBotName = name;
      }
    }

    return {
      streamsByProject,
      timelinesByProject,
      rootsByProject,
      activeSessionCountByProject,
      docCountByProject,
      keyResultCountByProject,
      openHumanQuestionsByProject,
      botNameById,
      flagshipBotName: flagshipBotName ?? firstActiveBotName,
    };
  }

  private assertBotExists(botId: string): void {
    const row = this.db
      .prepare("SELECT bot_id, kind FROM sf_bots WHERE bot_id = ? AND status <> 'retired' LIMIT 1")
      .get(botId);
    if (!row) {
      throw new Error(`BOT_NOT_FOUND: defaultBotId "${botId}" does not exist or is retired`);
    }
    if (String(row.kind) === "tool_carrier") {
      throw new Error(`TOOL_CARRIER_ROLE_FORBIDDEN: 工具载体 BOT "${botId}" 不能担任项目岗位`);
    }
  }

  getFlagshipBot(): { readonly botId: string; readonly name: string } | null {
    const flagship = this.db
      .prepare("SELECT bot_id, name FROM sf_bots WHERE is_flagship = 1 AND status = 'active' AND kind = 'agent' LIMIT 1")
      .get();
    if (flagship) {
      return { botId: String(flagship.bot_id), name: String(flagship.name) };
    }
    const fallback = this.db
      .prepare("SELECT bot_id, name FROM sf_bots WHERE status = 'active' AND kind = 'agent' ORDER BY created_at ASC LIMIT 1")
      .get();
    return fallback ? { botId: String(fallback.bot_id), name: String(fallback.name) } : null;
  }

  listBotsBrief(): readonly BotBriefView[] {
    return this.db
      .prepare("SELECT bot_id, name, is_flagship, status, kind FROM sf_bots ORDER BY is_flagship DESC, created_at ASC")
      .all()
      .map((r) => ({
        botId: String(r.bot_id),
        name: String(r.name),
        isFlagship: Number(r.is_flagship) === 1,
        status: String(r.status),
        kind: String(r.kind ?? "agent") === "tool_carrier" ? "tool_carrier" : "agent",
      }));
  }

  private readProjectRoots(projectId?: string): ProjectRootView[] {
    const query = this.db.prepare(
      `SELECT r.*, s.name AS stream_name
       FROM sf_project_roots r
       LEFT JOIN sf_streams s ON s.stream_id = r.stream_id
       ${projectId === undefined ? "" : "WHERE r.project_id = ?"}
       ORDER BY r.created_at ASC`,
    );
    const rows = projectId === undefined ? query.all() : query.all(projectId);
    return rows.map((r) => ({
      rootId: String(r.root_id),
      projectId: String(r.project_id),
      streamId: strOrNull(r.stream_id),
      streamName: strOrNull(r.stream_name),
      path: String(r.path),
      label: String(r.label ?? ""),
      addedBy: String(r.added_by ?? "owner"),
      purpose: String(r.purpose ?? "workspace") === "artifacts" ? "artifacts" : "workspace",
      createdAt: String(r.created_at),
    }));
  }

  listProjectRoots(projectId: string): readonly ProjectRootView[] {
    return this.readProjectRoots(projectId);
  }

  /**
   * v3.1 KR evidence: materialize a session's own workspace cwd as a real `sf_project_roots`
   * row so `sf_kr_deliveries.root_id` FK + CHECK constraints hold without an Owner pre-binding.
   * - Only an existing, absolute, real directory qualifies (realpath resolves junctions/symlinks).
   * - Idempotent by project + normalized path (Windows case/separator-insensitive): an existing
   *   row is reused regardless of its purpose; otherwise a purpose='artifacts' row is inserted.
   * - Never mutates/deletes an explicit root owned by the Owner; `removeProjectRoot` still works
   *   and the root is simply re-materialized on the next submit/accept/reverify.
   */
  ensureSessionWorkspaceRoot(projectId: string, rawPath: string, label = "会话工作区"): ProjectRootView | null {
    const input = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!input || input.includes("\0") || !isAbsolute(input)) return null;
    let realDir: string;
    try {
      realDir = realpathSync(input);
      if (!statSync(realDir).isDirectory()) return null;
    } catch {
      return null;
    }
    const normPath = normalizePathString(realDir);
    const pathKey = comparablePathKey(normPath);
    if (!pathKey) return null;
    const pid = typeof projectId === "string" ? projectId.trim() : "";
    if (!pid) return null;
    return inImmediateTx(this.db, () => {
      const proj = this.db.prepare("SELECT project_id FROM sf_projects WHERE project_id = ?").get(pid);
      if (!proj) return null;
      const existing = this.readProjectRoots(pid).find((r) => comparablePathKey(r.path) === pathKey);
      if (existing) return existing;
      const rootId = nextId("projectRoot");
      this.db
        .prepare(
          `INSERT INTO sf_project_roots (root_id, project_id, stream_id, path, label, added_by, created_at, purpose)
           VALUES (?, ?, NULL, ?, ?, 'system:session-workspace', ?, 'artifacts')`,
        )
        .run(rootId, pid, normPath, (label ?? "").trim() || "会话工作区", nowIso());
      return this.readProjectRoots(pid).find((r) => r.rootId === rootId) ?? null;
    });
  }

  /**
   * v3.1 KR evidence: every project-bound session's cwd (active / idle / opening first, then
   * closed / lost and host-archived history — past outputs stay reachable), deduped by normalized
   * path. Rows with empty cwd are skipped; existence is checked later by ensureSessionWorkspaceRoot.
   */
  listProjectSessionWorkspaceCwds(projectId: string): readonly string[] {
    const pid = typeof projectId === "string" ? projectId.trim() : "";
    if (!pid) return [];
    const rows = this.db
      .prepare(
        `SELECT cwd FROM sf_sessions
          WHERE project_id = ? AND cwd IS NOT NULL AND length(trim(cwd)) > 0
          ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'opening' THEN 1 WHEN 'idle' THEN 2 ELSE 3 END,
                   COALESCE(last_seen_at, opened_at) DESC, session_uid ASC`,
      )
      .all(pid);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const row of rows) {
      const cwd = String(row.cwd ?? "").trim();
      if (!cwd) continue;
      const key = comparablePathKey(cwd);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(cwd);
    }
    return out;
  }

  /** Mutation readback is one stream. Avoid fetching all streams and doing two reads per sibling. */
  private readStream(projectId: string, streamId: string): StreamView | null {
    const row = this.db.prepare(`${STREAM_SELECT} WHERE s.project_id = ? AND s.stream_id = ?`)
      .get(projectId, streamId);
    if (!row) return null;
    const timelines = this.db
      .prepare(
        `SELECT tl.*
         FROM sf_timeline_links tl
         JOIN sf_sessions s ON s.session_uid = tl.session_uid
         WHERE s.stream_id = ?
         ORDER BY tl.synced_at DESC`,
      )
      .all(streamId)
      .map((r) => this.mapTimelineLinkRow(r));
    const count = this.db.prepare(
      `SELECT count(*) AS n FROM sf_sessions s WHERE s.stream_id = ? AND ${VISIBLE_ROOT_SESSION_SQL}`,
    ).get(streamId);
    return mapStreamRow(row, Number(count?.n ?? 0), timelines);
  }

  listKeyResults(projectId: string): readonly ProjectKeyResultView[] {
    const rows = this.db
      .prepare(
        `${KR_SELECT_SQL}
         WHERE kr.project_id = ?
         ORDER BY CASE kr.lifecycle WHEN 'pending_acceptance' THEN 0 WHEN 'rework' THEN 1 WHEN 'active' THEN 2
                  WHEN 'achieved' THEN 3 WHEN 'legacy_unreviewed' THEN 4 ELSE 5 END, kr.created_at ASC`,
      )
      .all(projectId);
    return rows.map(mapKeyResultRow);
  }

  private mapQuestionTicketRow(r: Record<string, unknown>): QuestionTicketView {
    return {
      ticketId: String(r.ticket_id),
      projectId: r.project_id === null || r.project_id === undefined ? null : String(r.project_id),
      projectName: r.project_name === null || r.project_name === undefined ? null : String(r.project_name),
      streamId: r.stream_id === null || r.stream_id === undefined ? null : String(r.stream_id),
      streamName: r.stream_name === null || r.stream_name === undefined ? null : String(r.stream_name),
      sourceSessionUid: r.source_session_uid === null || r.source_session_uid === undefined ? null : String(r.source_session_uid),
      sourceHostSessionId: String(r.source_host_session_id ?? ""),
      sourceBotId: r.source_bot_id === null || r.source_bot_id === undefined ? null : String(r.source_bot_id),
      sourceBotName: r.source_bot_name === null || r.source_bot_name === undefined ? null : String(r.source_bot_name),
      leaderBotId: r.leader_bot_id === null || r.leader_bot_id === undefined ? null : String(r.leader_bot_id),
      leaderBotName: r.leader_bot_name === null || r.leader_bot_name === undefined ? null : String(r.leader_bot_name),
      leaderSessionUid: r.leader_session_uid === null || r.leader_session_uid === undefined ? null : String(r.leader_session_uid),
      dshCallId: r.dsh_call_id === null || r.dsh_call_id === undefined ? null : String(r.dsh_call_id),
      questions: parseJsonSafe<QuestionItemSpec[]>(r.questions_json, []),
      status: String(r.status) as QuestionTicketStatus,
      handledByKind: r.handled_by_kind === null || r.handled_by_kind === undefined ? null : String(r.handled_by_kind),
      handledById: r.handled_by_id === null || r.handled_by_id === undefined ? null : String(r.handled_by_id),
      leaderContext: String(r.leader_context ?? ""),
      recommendation: String(r.recommendation ?? ""),
      answers: r.answers_json ? parseJsonSafe<QuestionAnswerItem[] | null>(r.answers_json, null) : null,
      createdAt: String(r.created_at),
      resolvedAt: r.resolved_at === null || r.resolved_at === undefined ? null : String(r.resolved_at),
    };
  }

  listQuestionTickets(filter?: {
    readonly projectId?: string | null;
    readonly status?: QuestionTicketStatus;
    readonly limit?: number;
  }): readonly QuestionTicketView[] {
    const conds: string[] = [];
    const params: unknown[] = [];
    if (filter?.projectId) {
      conds.push("t.project_id = ?");
      params.push(filter.projectId);
    }
    if (filter?.status) {
      conds.push("t.status = ?");
      params.push(filter.status);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(100, Math.floor(filter?.limit ?? 50)));
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT t.*, p.name AS project_name, s.name AS stream_name,
                sb.name AS source_bot_name, lb.name AS leader_bot_name
         FROM sf_question_tickets t
         LEFT JOIN sf_projects p ON p.project_id = t.project_id
         LEFT JOIN sf_streams s ON s.stream_id = t.stream_id
         LEFT JOIN sf_bots sb ON sb.bot_id = t.source_bot_id
         LEFT JOIN sf_bots lb ON lb.bot_id = t.leader_bot_id
         ${where}
         ORDER BY CASE t.status WHEN 'awaiting_human' THEN 0 WHEN 'escalated_to_pm' THEN 1 WHEN 'routed_to_leader' THEN 2 ELSE 3 END,
                  t.created_at DESC
         LIMIT ?`,
      )
      .all(...params);
    return rows.map((r) => this.mapQuestionTicketRow(r));
  }

  getQuestionTicket(ticketId: string): QuestionTicketView | null {
    const r = this.db
      .prepare(
        `SELECT t.*, p.name AS project_name, s.name AS stream_name,
                sb.name AS source_bot_name, lb.name AS leader_bot_name
         FROM sf_question_tickets t
         LEFT JOIN sf_projects p ON p.project_id = t.project_id
         LEFT JOIN sf_streams s ON s.stream_id = t.stream_id
         LEFT JOIN sf_bots sb ON sb.bot_id = t.source_bot_id
         LEFT JOIN sf_bots lb ON lb.bot_id = t.leader_bot_id
         WHERE t.ticket_id = ?`,
      )
      .get(ticketId);
    return r ? this.mapQuestionTicketRow(r) : null;
  }

  private buildProjectSummary(r: Record<string, unknown>, ctx?: ProjectBatchContext): ProjectSummaryView {
    const projectId = String(r.project_id);
    const batch = ctx ?? this.loadProjectBatchContext(projectId);
    const timelines = batch.timelinesByProject.get(projectId) ?? [];
    const streams = batch.streamsByProject.get(projectId) ?? [];
    const roots = batch.rootsByProject.get(projectId) ?? [];
    const activeSessionCount = batch.activeSessionCountByProject.get(projectId) ?? 0;
    const docCount = batch.docCountByProject.get(projectId) ?? 0;
    const keyResultCount = batch.keyResultCountByProject.get(projectId) ?? 0;
    const openHumanQuestions = batch.openHumanQuestionsByProject.get(projectId) ?? 0;

    const defaultBotId = r.default_bot_id === null || r.default_bot_id === undefined ? null : String(r.default_bot_id);
    const defaultBotName = defaultBotId
      ? (batch.botNameById.get(defaultBotId) ?? null)
      : batch.flagshipBotName;

    return {
      projectId,
      key: String(r.key),
      name: String(r.name),
      type: String(r.type) as ProjectSummaryView["type"],
      contentKind: r.content_kind === null || r.content_kind === undefined ? null : (String(r.content_kind) as "video" | "article"),
      status: String(r.status) as ProjectSummaryView["status"],
      rootPath: roots[0]?.path ?? (r.root_path === null || r.root_path === undefined ? null : String(r.root_path)),
      roots,
      defaultBotId,
      defaultBotName,
      leaderQuestionIntercept: Number(r.leader_question_intercept ?? 1) === 1,
      streamCount: streams.length,
      activeSessionCount,
      docCount,
      keyResultCount,
      openHumanQuestions,
      progress: computeWeightedStreamProgress(streams, timelines),
      updatedAt: String(r.updated_at),
    };
  }

  listProjects(): readonly ProjectSummaryView[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM sf_projects
         ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, updated_at DESC`,
      )
      .all();
    if (rows.length === 0) return [];
    const ctx = this.loadProjectBatchContext();
    return rows.map((r) => this.buildProjectSummary(r, ctx));
  }

  /** Side-effect-free project status read (used by runtime-binding / archive guards). */
  getProjectStatusById(projectId: string): string | null {
    const row = this.db.prepare("SELECT status FROM sf_projects WHERE project_id = ?").get(projectId);
    return row ? String(row.status) : null;
  }

  getProjectDetail(projectKey: string): ProjectDetailView | null {
    const row = this.db.prepare("SELECT * FROM sf_projects WHERE key = ? OR project_id = ?").get(projectKey, projectKey);
    if (!row) return null;
    const projectId = String(row.project_id);
    const ctx = this.loadProjectBatchContext(projectId);
    const project = this.buildProjectSummary(row, ctx);
    const streams = ctx.streamsByProject.get(projectId) ?? [];
    const roots = ctx.rootsByProject.get(projectId) ?? [];
    const timelines = ctx.timelinesByProject.get(projectId) ?? [];
    const keyResults = this.listKeyResults(projectId);

    const allDocs = this.db
      .prepare(
        `SELECT * FROM sf_docs
         WHERE project_id = ? OR (scope_kind = 'project' AND scope_id = ?)
         ORDER BY version DESC, updated_at DESC`,
      )
      .all(projectId, project.key)
      .map(mapDocRow);

    const goalVersions = allDocs
      .filter((d) => /(^|\/)goal\.v\d+\.md$/i.test(d.path) || d.kind === "prd" || d.title.includes("目标"))
      .sort((a, b) => b.version - a.version);
    const activeGoal = goalVersions.find((d) => d.status === "active") ?? goalVersions[0] ?? null;
    const goalDoc = activeGoal
      ? {
          ...activeGoal,
          content: this.files.readText(activeGoal.path) ?? "",
          versions: goalVersions,
        }
      : null;

    const docs = allDocs.filter((d) => d.status === "active");
    const sessions = this.listSessions({ projectId });
    const presence = this.listPresence(projectId);
    const scopeOverlaps = detectScopeOverlaps(presence);
    const steeringRoom = this.ensureSteeringRoom(projectId, "system");
    const rooms = this.listRooms(projectId);
    const questionTickets = this.listQuestionTickets({ projectId, limit: 50 });
    const memberships = this.db
      .prepare(
        `SELECT m.*, b.name AS bot_name, st.name AS stream_name, rn.name AS runtime_node_name,
                s.session_id AS host_session_id, s.title AS session_title, s.status AS session_status
         FROM sf_project_memberships m
         LEFT JOIN sf_bots b ON b.bot_id = m.bot_id
         LEFT JOIN sf_streams st ON st.stream_id = m.stream_id
         LEFT JOIN sf_sessions s ON s.session_uid = m.session_uid
         LEFT JOIN sf_runtime_nodes rn ON rn.node_id = m.runtime_node_id
         WHERE m.project_id = ? AND m.status = 'active'
         ORDER BY CASE m.role WHEN 'pm' THEN 0 WHEN 'leader' THEN 1 ELSE 2 END, m.created_at ASC`,
      )
      .all(projectId)
      .map(mapMembershipRow);
    const goalProposals = this.db
      .prepare(
        `SELECT * FROM sf_goal_proposals
         WHERE project_id = ?
         ORDER BY CASE status WHEN 'proposed' THEN 0 ELSE 1 END, created_at DESC`,
      )
      .all(projectId)
      .map(mapGoalProposalRow);

    return {
      project,
      goalDoc,
      roots,
      keyResults,
      streams,
      docs,
      sessions,
      timelines,
      presence,
      scopeOverlaps,
      rooms,
      steeringRoom,
      questionTickets,
      memberships,
      goalProposals,
    };
  }

  ensureSteeringRoom(projectId: string, actorId: string): RoomView {
    const existing = this.db
      .prepare("SELECT * FROM sf_rooms WHERE project_id = ? AND status = 'active' ORDER BY CASE WHEN name LIKE '%项目推进组%' OR name LIKE '%项目推进小组%' THEN 0 ELSE 1 END, created_at ASC LIMIT 1")
      .get(projectId);
    if (existing) {
      return this.listRooms(projectId).find((r) => r.roomId === String(existing.room_id))!;
    }
    return this.createRoom(projectId, "项目推进组", "对齐总目标、拆分关键成果与权重、处理团队升级问题", actorId);
  }

  createProject(input: CreateProjectInput): ProjectSummaryView {
    const projectId = nextId("project");
    const now = nowIso();
    const rawKey = input.key && input.key.trim().length > 0 ? input.key.trim() : deriveProjectKey(input.name, projectId.slice(-6));
    const normRoot = input.rootPath ? normalizePathString(input.rootPath) : null;
    const defaultBotId = input.defaultBotId && input.defaultBotId.trim().length > 0 ? input.defaultBotId.trim() : null;
    if (defaultBotId) {
      // v3.1: creating a project with a default PM MUST go through unified provisioning
      // (Bot + session title + role, native session commit/compensation). The storage layer
      // refuses to mint an unsessioned active PM membership on its own.
      throw new Error("PROVISION_REQUIRED: 新建项目并任命默认项目经理必须经统一 provisioning 绑定原生会话");
    }

    inImmediateTx(this.db, () => {
      // Ensure unique key if auto-derived collides
      let key = rawKey;
      if (this.db.prepare("SELECT project_id FROM sf_projects WHERE key = ?").get(key)) {
        key = `${rawKey}-${projectId.slice(-4).toLowerCase()}`;
      }
      this.db
        .prepare(
          `INSERT INTO sf_projects
           (project_id, key, name, type, content_kind, status, root_path, default_bot_id, memory_scope, board_scope, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          projectId,
          key,
          input.name.trim(),
          input.type,
          input.contentKind ?? null,
          normRoot,
          defaultBotId,
          `project:${key}`,
          `board:${key}`,
          now,
          now,
        );
      if (normRoot) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO sf_project_roots (root_id, project_id, stream_id, path, label, added_by, created_at)
             VALUES (?, ?, NULL, ?, '主工作目录', 'owner', ?)`,
          )
          .run(nextId("projectRoot"), projectId, normRoot, now);
      }
      this.ensureSteeringRoom(projectId, "system");
    });

    const row = this.db.prepare("SELECT * FROM sf_projects WHERE project_id = ?").get(projectId)!;
    return this.buildProjectSummary(row);
  }

  updateProject(projectKey: string, patch: UpdateProjectInput): ProjectSummaryView | null {
    const now = nowIso();
    const projectId = inImmediateTx(this.db, () => {
      const existing = this.db
        .prepare("SELECT * FROM sf_projects WHERE key = ? OR project_id = ?")
        .get(projectKey, projectKey);
      if (!existing) return null;
      const pid = String(existing.project_id);

      let nextName = String(existing.name);
      if (patch.name !== undefined) {
        const trimmed = patch.name.trim();
        if (trimmed.length === 0) {
          throw new Error("INVALID_PROJECT_NAME: 项目名称不能为空");
        }
        nextName = trimmed;
      }

      let nextType = String(existing.type) as "code" | "content" | "ops" | "mixed";
      if (patch.type !== undefined) {
        if (!["code", "content", "ops", "mixed"].includes(patch.type)) {
          throw new Error(`INVALID_PROJECT_TYPE: 不支持的项目类型 ${String(patch.type)}`);
        }
        nextType = patch.type;
      }

      let nextContentKind: "video" | "article" | null = null;
      if (nextType === "content") {
        if (patch.contentKind !== undefined) {
          nextContentKind =
            patch.contentKind === "video" || patch.contentKind === "article"
              ? patch.contentKind
              : null;
        } else {
          const existingKind = existing.content_kind;
          nextContentKind =
            existingKind === "video" || existingKind === "article" ? existingKind : null;
        }
      }

      let nextStatus = String(existing.status) as "active" | "paused" | "archived";
      if (patch.status !== undefined) {
        if (!["active", "paused", "archived"].includes(patch.status)) {
          throw new Error(`INVALID_PROJECT_STATUS: 不支持的项目状态 ${String(patch.status)}`);
        }
        nextStatus = patch.status;
      }

      const nextArchivedAt =
        nextStatus === "archived"
          ? (String(existing.status) === "archived" && existing.archived_at ? String(existing.archived_at) : now)
          : null;

      this.db
        .prepare(
          `UPDATE sf_projects
           SET name = ?, type = ?, content_kind = ?, status = ?, archived_at = ?, updated_at = ?
           WHERE project_id = ?`,
        )
        .run(nextName, nextType, nextContentKind, nextStatus, nextArchivedAt, now, pid);
      if (nextStatus === "archived") {
        // Archived projects must never retain active remote-runtime bindings: otherwise
        // sf_project_memberships.runtime_node_id (ON DELETE RESTRICT) permanently blocks
        // removing that runtime node even though the project is no longer routable.
        this.db
          .prepare(
            `UPDATE sf_project_memberships
             SET runtime_node_id = NULL, updated_at = ?
             WHERE project_id = ? AND runtime_node_id IS NOT NULL`,
          )
          .run(now, pid);
      }
      return pid;
    });
    if (!projectId) return null;
    const updated = this.db.prepare("SELECT * FROM sf_projects WHERE project_id = ?").get(projectId)!;
    return this.buildProjectSummary(updated);
  }

  deleteProject(projectKey: string): DeleteProjectResult | null {
    const now = nowIso();
    return inImmediateTx(this.db, () => {
      const proj = this.db
        .prepare("SELECT project_id, key, name FROM sf_projects WHERE key = ? OR project_id = ?")
        .get(projectKey, projectKey);
      if (!proj) return null;
      const projectId = String(proj.project_id);
      const key = String(proj.key);
      const name = String(proj.name);

      // sf_station_tasks.project_id/room_id/membership_id are intentionally soft references.
      // Remove all tasks tied to this project (including legacy rows with NULL project_id but
      // a project room/membership) so they cannot keep an otherwise removable runtime node busy.
      const stationTaskRes = this.db
        .prepare(
          `DELETE FROM sf_station_tasks
           WHERE project_id = ?
              OR room_id IN (SELECT room_id FROM sf_rooms WHERE project_id = ?)
              OR membership_id IN (SELECT membership_id FROM sf_project_memberships WHERE project_id = ?)`,
        )
        .run(projectId, projectId, projectId);

      LibraryStore.detachProject(this.db, projectId);

      // Ordered FK-safe cleanup across all 11 tables referencing sf_projects (ZERO memory.sqlite deletion!)
      const sessRes = this.db
        .prepare("UPDATE sf_sessions SET project_id = NULL, stream_id = NULL, last_seen_at = ? WHERE project_id = ?")
        .run(now, projectId);
      this.db
        .prepare(
          `UPDATE sf_sessions SET stream_id = NULL, last_seen_at = ?
           WHERE stream_id IN (SELECT stream_id FROM sf_streams WHERE project_id = ?)`,
        )
        .run(now, projectId);

      this.db
        .prepare("UPDATE sf_session_presence SET project_id = NULL, updated_at = ? WHERE project_id = ?")
        .run(now, projectId);

      const docRes = this.db
        .prepare("UPDATE sf_docs SET project_id = NULL, updated_at = ? WHERE project_id = ?")
        .run(now, projectId);

      const roomRes = this.db
        .prepare("UPDATE sf_rooms SET project_id = NULL, status = 'archived', updated_at = ? WHERE project_id = ?")
        .run(now, projectId);

      this.db
        .prepare("UPDATE sf_approvals SET project_id = NULL WHERE project_id = ?")
        .run(projectId);

      this.db
        .prepare("UPDATE sf_attention SET project_id = NULL WHERE project_id = ?")
        .run(projectId);

      const ticketRes = this.db
        .prepare("UPDATE sf_question_tickets SET project_id = NULL, stream_id = NULL WHERE project_id = ?")
        .run(projectId);
      this.db
        .prepare(
          `UPDATE sf_question_tickets SET stream_id = NULL
           WHERE stream_id IN (SELECT stream_id FROM sf_streams WHERE project_id = ?)`,
        )
        .run(projectId);

      // v3.1 KR governance: deliveries (kr_id RESTRICT) and proposals must be removed before KRs.
      // Deliveries also reference sf_project_roots(root_id) — delete deliveries first.
      const deliveryRes = this.db
        .prepare("DELETE FROM sf_kr_deliveries WHERE project_id = ?")
        .run(projectId);
      const proposalRes = this.db
        .prepare("DELETE FROM sf_kr_proposals WHERE project_id = ?")
        .run(projectId);
      const rootRes = this.db
        .prepare("DELETE FROM sf_project_roots WHERE project_id = ?")
        .run(projectId);
      const krRes = this.db
        .prepare("DELETE FROM sf_project_key_results WHERE project_id = ?")
        .run(projectId);
      this.db
        .prepare("DELETE FROM sf_goal_proposals WHERE project_id = ?")
        .run(projectId);
      this.db
        .prepare("DELETE FROM sf_project_memberships WHERE project_id = ?")
        .run(projectId);

      this.db
        .prepare("DELETE FROM sf_stream_progress_weights WHERE project_id = ?")
        .run(projectId);
      const streamRes = this.db
        .prepare("DELETE FROM sf_streams WHERE project_id = ?")
        .run(projectId);

      this.db
        .prepare("DELETE FROM sf_projects WHERE project_id = ?")
        .run(projectId);

      return {
        projectId,
        key,
        name,
        detachedSessions: Number(sessRes.changes),
        removedStreams: Number(streamRes.changes),
        detachedDocs: Number(docRes.changes),
        removedRoots: Number(rootRes.changes),
        removedKeyResults: Number(krRes.changes),
        removedKrDeliveries: Number(deliveryRes.changes),
        removedKrProposals: Number(proposalRes.changes),
        removedStationTasks: Number(stationTaskRes.changes),
        archivedRooms: Number(roomRes.changes),
        detachedTickets: Number(ticketRes.changes),
      };
    });
  }

  bindProjectRoot(projectKey: string, rootPath: string | null): ProjectSummaryView | null {
    const normalized = rootPath && rootPath.trim().length > 0 ? normalizePathString(rootPath) : null;
    const now = nowIso();
    const projectId = inImmediateTx(this.db, () => {
      const existing = this.db.prepare("SELECT project_id FROM sf_projects WHERE key = ? OR project_id = ?").get(projectKey, projectKey);
      if (!existing) return null;
      const pid = String(existing.project_id);
      this.db
        .prepare("UPDATE sf_projects SET root_path = ?, updated_at = ? WHERE project_id = ?")
        .run(normalized, now, pid);
      if (normalized) {
        this.db
          .prepare(
            `INSERT INTO sf_project_roots (root_id, project_id, stream_id, path, label, added_by, created_at)
             VALUES (?, ?, NULL, ?, '关联目录', 'owner', ?)
             ON CONFLICT(project_id, path) DO NOTHING`,
          )
          .run(nextId("projectRoot"), pid, normalized, now);
      }
      return pid;
    });
    if (!projectId) return null;
    const updated = this.db.prepare("SELECT * FROM sf_projects WHERE project_id = ?").get(projectId)!;
    return this.buildProjectSummary(updated);
  }

  addProjectRoot(params: {
    readonly projectKey: string;
    readonly path: string;
    readonly label?: string;
    readonly streamId?: string | null;
    readonly addedBy: string;
    readonly purpose?: "workspace" | "artifacts";
  }): ProjectRootView | null {
    const normPath = normalizePathString(params.path);
    if (!normPath) return null;
    const purpose: "workspace" | "artifacts" = params.purpose === "artifacts" ? "artifacts" : "workspace";
    const now = nowIso();
    const rootId = nextId("projectRoot");
    const projectId = inImmediateTx(this.db, () => {
      const proj = this.db.prepare("SELECT project_id, root_path FROM sf_projects WHERE key = ? OR project_id = ?").get(params.projectKey, params.projectKey);
      if (!proj) return null;
      const pid = String(proj.project_id);
      this.db
        .prepare(
          `INSERT INTO sf_project_roots (root_id, project_id, stream_id, path, label, added_by, created_at, purpose)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(project_id, path) DO UPDATE SET
             stream_id = COALESCE(excluded.stream_id, sf_project_roots.stream_id),
             label = COALESCE(NULLIF(excluded.label, ''), sf_project_roots.label),
             purpose = CASE WHEN excluded.purpose = 'artifacts' THEN 'artifacts' ELSE sf_project_roots.purpose END`,
        )
        .run(rootId, pid, params.streamId ?? null, normPath, (params.label ?? "").trim(), params.addedBy, now, purpose);
      if (!proj.root_path && purpose === "workspace") {
        this.db.prepare("UPDATE sf_projects SET root_path = ?, updated_at = ? WHERE project_id = ?").run(normPath, now, pid);
      }
      return pid;
    });
    if (!projectId) return null;
    return this.listProjectRoots(projectId).find((r) => r.path === normPath) ?? null;
  }

  removeProjectRoot(projectKey: string, rootId: string): boolean {
    return inImmediateTx(this.db, () => {
      const proj = this.db.prepare("SELECT project_id FROM sf_projects WHERE key = ? OR project_id = ?").get(projectKey, projectKey);
      if (!proj) return false;
      const projectId = String(proj.project_id);
      const res = this.db.prepare("DELETE FROM sf_project_roots WHERE project_id = ? AND root_id = ?").run(projectId, rootId);
      if (Number(res.changes) > 0) {
        const firstRemaining = this.listProjectRoots(projectId)[0]?.path ?? null;
        this.db.prepare("UPDATE sf_projects SET root_path = ?, updated_at = ? WHERE project_id = ?").run(firstRemaining, nowIso(), projectId);
        return true;
      }
      return false;
    });
  }

  createStream(params: {
    readonly projectKey: string;
    readonly name: string;
    readonly description?: string;
    readonly leaderBotId?: string | null;
    readonly weight?: number;
    readonly actorId: string;
  }): StreamView | null {
    const proj = this.db.prepare("SELECT project_id FROM sf_projects WHERE key = ? OR project_id = ?").get(params.projectKey, params.projectKey);
    if (!proj) return null;
    const projectId = String(proj.project_id);
    const streamId = nextId("stream");
    const key = deriveProjectKey(params.name, streamId.slice(-4));
    const now = nowIso();
    if (params.leaderBotId && params.leaderBotId.trim().length > 0) {
      // v3.1: a stream leader is only ever created by the unified provisioning orchestrator
      // (which spawns/binds the native session and compensates the stream on failure).
      throw new Error("PROVISION_REQUIRED: 建线并任命负责人必须经统一 provisioning 绑定原生会话");
    }
    inImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO sf_streams (stream_id, project_id, key, name, description, status, leader_bot_id, created_at)
           VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
        )
        .run(streamId, projectId, key, params.name.trim(), (params.description ?? "").trim(), params.leaderBotId ?? null, now);
      if (typeof params.weight === "number" && params.weight >= 0) {
        this.db
          .prepare(
            `INSERT INTO sf_stream_progress_weights (project_id, stream_id, progress_weight, updated_at, updated_by)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(projectId, streamId, params.weight, now, params.actorId);
      }
    });
    return this.readStream(projectId, streamId);
  }

  updateStreamLeader(projectKey: string, streamId: string, leaderBotId: string | null, leaderSessionUid?: string | null): StreamView | null {
    const now = nowIso();
    const projectId = inImmediateTx(this.db, () => {
      const proj = this.db.prepare("SELECT project_id FROM sf_projects WHERE key = ? OR project_id = ?").get(projectKey, projectKey);
      if (!proj) return null;
      const pid = String(proj.project_id);
      const existingStream = this.db
        .prepare("SELECT stream_id, name, leader_bot_id, leader_session_uid FROM sf_streams WHERE stream_id = ? AND project_id = ?")
        .get(streamId, pid);
      if (!existingStream) return null;

      const cleanBotId = leaderBotId && leaderBotId.trim().length > 0 ? leaderBotId.trim() : null;
      if (cleanBotId) {
        this.assertBotExists(cleanBotId);
      }
      const prevBotId = existingStream.leader_bot_id ? String(existingStream.leader_bot_id) : null;
      const prevSessUid = existingStream.leader_session_uid ? String(existingStream.leader_session_uid) : null;
      const nextSessionUid =
        cleanBotId === null
          ? null
          : leaderSessionUid !== undefined
            ? leaderSessionUid
            : (prevBotId === cleanBotId ? prevSessUid : null);

      this.db
        .prepare(
          `UPDATE sf_streams SET leader_bot_id = ?, leader_session_uid = ?
           WHERE stream_id = ? AND project_id = ?`,
        )
        .run(cleanBotId, nextSessionUid, streamId, pid);

      // Dual-write sync to `sf_project_memberships`
      if (cleanBotId === null) {
        this.db
          .prepare(
            "UPDATE sf_project_memberships SET status = 'inactive', runtime_node_id = NULL, updated_at = ? WHERE project_id = ? AND stream_id = ? AND role = 'leader' AND status = 'active'",
          )
          .run(now, pid, streamId);
      } else {
        const activeLeader = this.db
          .prepare(
            "SELECT membership_id, bot_id FROM sf_project_memberships WHERE project_id = ? AND stream_id = ? AND role = 'leader' AND status = 'active' LIMIT 1",
          )
          .get(pid, streamId);
        if (activeLeader && String(activeLeader.bot_id) === cleanBotId) {
          this.db
            .prepare("UPDATE sf_project_memberships SET session_uid = ?, updated_at = ? WHERE membership_id = ?")
            .run(nextSessionUid, now, String(activeLeader.membership_id));
        } else {
          this.db
            .prepare(
              "UPDATE sf_project_memberships SET status = 'inactive', runtime_node_id = NULL, updated_at = ? WHERE project_id = ? AND stream_id = ? AND role = 'leader' AND status = 'active'",
            )
            .run(now, pid, streamId);
          const validSess =
            nextSessionUid && this.db.prepare("SELECT session_uid FROM sf_sessions WHERE session_uid = ?").get(nextSessionUid)
              ? nextSessionUid
              : null;
          this.db
            .prepare(
              `INSERT INTO sf_project_memberships
               (membership_id, project_id, stream_id, bot_id, role, session_uid, preset_id, title, status, assigned_by, created_at, updated_at)
               VALUES (?, ?, ?, ?, 'leader', ?, ?, ?, 'active', 'owner', ?, ?)`,
            )
            .run(
              nextId("projectMembership"),
              pid,
              streamId,
              cleanBotId,
              validSess,
              defaultPresetForProjectRole("leader"),
              `${String(existingStream.name)} 负责人`,
              now,
              now,
            );
        }
      }
      return pid;
    });
    if (!projectId) return null;
    return this.readStream(projectId, streamId);
  }

  setProjectGovernance(
    projectKey: string,
    patch: { readonly defaultBotId?: string | null; readonly leaderQuestionIntercept?: boolean },
  ): ProjectSummaryView | null {
    const now = nowIso();
    const projectId = inImmediateTx(this.db, () => {
      const proj = this.db.prepare("SELECT * FROM sf_projects WHERE key = ? OR project_id = ?").get(projectKey, projectKey);
      if (!proj) return null;
      const pid = String(proj.project_id);
      let nextBot: string | null = proj.default_bot_id ? String(proj.default_bot_id) : null;
      if (patch.defaultBotId !== undefined) {
        const trimmed = patch.defaultBotId === null ? null : patch.defaultBotId.trim() || null;
        if (trimmed !== null) {
          // v3.1: switching PM must go through unified provisioning (three factors + session).
          throw new Error("PROVISION_REQUIRED: 变更项目经理必须经统一 provisioning 绑定原生会话");
        }
        nextBot = trimmed;
      }
      const nextIntercept =
        patch.leaderQuestionIntercept !== undefined
          ? (patch.leaderQuestionIntercept ? 1 : 0)
          : Number(proj.leader_question_intercept ?? 1);
      this.db
        .prepare("UPDATE sf_projects SET default_bot_id = ?, leader_question_intercept = ?, updated_at = ? WHERE project_id = ?")
        .run(nextBot, nextIntercept, now, pid);

      // Dual-write sync to `sf_project_memberships` when defaultBotId is cleared
      if (patch.defaultBotId !== undefined) {
        if (nextBot === null) {
          this.db
            .prepare(
            "UPDATE sf_project_memberships SET status = 'inactive', runtime_node_id = NULL, updated_at = ? WHERE project_id = ? AND role = 'pm' AND status = 'active'",
            )
            .run(now, pid);
        }
      }
      return pid;
    });
    if (!projectId) return null;
    const updated = this.db.prepare("SELECT * FROM sf_projects WHERE project_id = ?").get(projectId)!;
    return this.buildProjectSummary(updated);
  }

  upsertKeyResult(params: {
    readonly projectKey: string;
    readonly krId?: string;
    readonly streamId?: string | null;
    readonly title: string;
    readonly acceptance?: string;
    readonly status?: ProjectKeyResultView["status"];
    readonly ownerBotId?: string | null;
    readonly progressPct?: number;
    readonly actorId: string;
  }): ProjectKeyResultView | null {
    const id = params.krId?.trim() || nextId("keyResult");
    const status = params.status ?? "pending";
    const pct = Math.max(0, Math.min(100, Math.round(params.progressPct ?? (status === "achieved" ? 100 : 0))));
    const now = nowIso();
    const projectId = inImmediateTx(this.db, () => {
      const proj = this.db.prepare("SELECT project_id FROM sf_projects WHERE key = ? OR project_id = ?").get(params.projectKey, params.projectKey);
      if (!proj) return null;
      const pid = String(proj.project_id);
      const existing = this.db.prepare("SELECT kr_id FROM sf_project_key_results WHERE kr_id = ? AND project_id = ?").get(id, pid);
      if (existing) {
        this.db
          .prepare(
            `UPDATE sf_project_key_results
             SET stream_id = ?, title = ?, acceptance = ?, status = ?, owner_bot_id = ?, progress_pct = ?, updated_by = ?, updated_at = ?
             WHERE kr_id = ?`,
          )
          .run(params.streamId ?? null, params.title.trim(), (params.acceptance ?? "").trim(), status, params.ownerBotId ?? null, pct, params.actorId, now, id);
      } else {
        this.db
          .prepare(
            `INSERT INTO sf_project_key_results
             (kr_id, project_id, stream_id, title, acceptance, status, owner_bot_id, progress_pct, updated_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, pid, params.streamId ?? null, params.title.trim(), (params.acceptance ?? "").trim(), status, params.ownerBotId ?? null, pct, params.actorId, now, now);
      }
      return pid;
    });
    if (!projectId) return null;
    return this.listKeyResults(projectId).find((k) => k.krId === id) ?? null;
  }

  deleteKeyResult(krId: string): boolean {
    const res = this.db.prepare("DELETE FROM sf_project_key_results WHERE kr_id = ?").run(krId);
    return Number(res.changes) > 0;
  }

  createQuestionTicket(params: {
    readonly projectId: string | null;
    readonly streamId: string | null;
    readonly sourceSessionUid: string | null;
    readonly sourceHostSessionId: string;
    readonly sourceBotId: string | null;
    readonly leaderBotId: string | null;
    readonly leaderSessionUid: string | null;
    readonly dshCallId?: string | null;
    readonly questions: readonly QuestionItemSpec[];
    readonly status?: QuestionTicketStatus;
  }): QuestionTicketView {
    const ticketId = nextId("questionTicket");
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO sf_question_tickets
         (ticket_id, project_id, stream_id, source_session_uid, source_host_session_id,
          source_bot_id, leader_bot_id, leader_session_uid, dsh_call_id, questions_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ticketId,
        params.projectId,
        params.streamId,
        params.sourceSessionUid,
        params.sourceHostSessionId,
        params.sourceBotId,
        params.leaderBotId,
        params.leaderSessionUid,
        params.dshCallId ?? null,
        JSON.stringify(params.questions),
        params.status ?? "routed_to_leader",
        now,
      );
    return this.getQuestionTicket(ticketId)!;
  }

  escalateQuestionTicket(params: {
    readonly ticketId: string;
    readonly target: "pm" | "human";
    readonly leaderContext: string;
    readonly recommendation?: string;
    readonly actorKind: string;
    readonly actorId: string;
  }): QuestionTicketView | null {
    const nextStatus: QuestionTicketStatus = params.target === "human" ? "awaiting_human" : "escalated_to_pm";
    const res = this.db
      .prepare(
        `UPDATE sf_question_tickets
         SET status = ?, leader_context = ?, recommendation = ?, handled_by_kind = ?, handled_by_id = ?
         WHERE ticket_id = ? AND status IN ('routed_to_leader', 'escalated_to_pm')`,
      )
      .run(
        nextStatus,
        params.leaderContext.trim(),
        (params.recommendation ?? "").trim(),
        params.actorKind,
        params.actorId,
        params.ticketId,
      );
    if (Number(res.changes) === 0) return null;
    return this.getQuestionTicket(params.ticketId);
  }

  resolveQuestionTicket(params: {
    readonly ticketId: string;
    readonly status: "answered" | "aborted" | "timed_out";
    readonly answers?: readonly QuestionAnswerItem[] | null;
    readonly handledByKind?: string;
    readonly handledById?: string;
  }): QuestionTicketView | null {
    const res = this.db
      .prepare(
        `UPDATE sf_question_tickets
         SET status = ?, answers_json = ?, handled_by_kind = COALESCE(?, handled_by_kind),
             handled_by_id = COALESCE(?, handled_by_id), resolved_at = ?
         WHERE ticket_id = ? AND status IN ('routed_to_leader', 'escalated_to_pm', 'awaiting_human')`,
      )
      .run(
        params.status,
        params.answers ? JSON.stringify(params.answers) : null,
        params.handledByKind ?? null,
        params.handledById ?? null,
        nowIso(),
        params.ticketId,
      );
    if (Number(res.changes) === 0) return null;
    return this.getQuestionTicket(params.ticketId);
  }

  patrolProject(projectKey: string): ProjectPatrolReport | null {
    const detail = this.getProjectDetail(projectKey);
    if (!detail) return null;
    const streams = detail.streams.map((s) => {
      const openTickets = detail.questionTickets.filter(
        (t) => t.streamId === s.streamId && (t.status === "routed_to_leader" || t.status === "escalated_to_pm" || t.status === "awaiting_human"),
      ).length;
      let alert: string | null = null;
      if (s.progress.blockedLeaves > 0) alert = `存在 ${s.progress.blockedLeaves} 个阻塞任务节点，建议巡视纠偏`;
      else if (openTickets > 0) alert = `有 ${openTickets} 条执行提问待响应`;
      else if (s.status === "active" && s.progress.state === "not_started") alert = "尚未同步时间线任务树";
      return {
        streamId: s.streamId,
        name: s.name,
        leaderBotName: s.leaderBotName,
        weight: s.progressWeight,
        progress: s.progress,
        sessionCount: s.sessionCount,
        openTickets,
        alert,
      };
    });
    return {
      projectId: detail.project.projectId,
      projectName: detail.project.name,
      overallProgress: detail.project.progress,
      streams,
      awaitingHumanTickets: detail.questionTickets.filter((t) => t.status === "awaiting_human").length,
      routedLeaderTickets: detail.questionTickets.filter((t) => t.status === "routed_to_leader" || t.status === "escalated_to_pm").length,
      keyResultsSummary: {
        // v3.1: only Owner-approved, non-legacy, non-retired KRs count; "achieved" = Owner accepted.
        total: detail.keyResults.filter((k) => k.lifecycle !== "legacy_unreviewed" && k.lifecycle !== "retired").length,
        achieved: detail.keyResults.filter((k) => k.lifecycle === "achieved").length,
        atRisk: detail.keyResults.filter((k) => k.lifecycle === "rework").length,
        legacyUnreviewed: detail.keyResults.filter((k) => k.lifecycle === "legacy_unreviewed").length,
        pendingAcceptance: detail.keyResults.filter((k) => k.lifecycle === "pending_acceptance").length,
      },
    };
  }

  saveProjectGoal(projectKey: string, title: string, content: string, author: string): DocRecordView | null {
    const proj = this.db.prepare("SELECT * FROM sf_projects WHERE key = ? OR project_id = ?").get(projectKey, projectKey);
    if (!proj) return null;
    const projectId = String(proj.project_id);
    const canonicalKey = String(proj.key);
    const now = nowIso();

    const maxVerRow = this.db
      .prepare(
        `SELECT MAX(version) AS mv FROM sf_docs
         WHERE (project_id = ? OR (scope_kind = 'project' AND scope_id = ?))
           AND path LIKE 'docs/projects/%/goal.v%.md'`,
      )
      .get(projectId, canonicalKey);
    const nextVersion = Number(maxVerRow?.mv ?? 0) + 1;
    const relPath = `docs/projects/${canonicalKey}/goal.v${nextVersion}.md`;
    const written = this.files.write(relPath, content);
    const docId = nextId("doc");

    inImmediateTx(this.db, () => {
      // Mark earlier goal versions removed so only the newest is active
      this.db
        .prepare(
          `UPDATE sf_docs SET status = 'removed', updated_at = ?
           WHERE (project_id = ? OR (scope_kind = 'project' AND scope_id = ?))
             AND path LIKE 'docs/projects/%/goal.v%.md' AND status = 'active'`,
        )
        .run(now, projectId, canonicalKey);

      this.db
        .prepare(
          `INSERT INTO sf_docs
           (doc_id, project_id, scope_kind, scope_id, path, title, kind, version, sha256, status, created_at, updated_at)
           VALUES (?, ?, 'project', ?, ?, ?, 'prd', ?, ?, 'active', ?, ?)`,
        )
        .run(docId, projectId, canonicalKey, relPath, title.trim() || `${String(proj.name)} 目标 v${nextVersion}`, nextVersion, written.rawSha256, now, now);

      this.db
        .prepare(
          `INSERT INTO sf_content_versions
           (version_id, doc_id, version, path, sha256, size_bytes, author, note, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'goal updated', ?)`,
        )
        .run(nextId("contentVersion"), docId, nextVersion, relPath, written.rawSha256, written.sizeBytes, author, now);

      this.db.prepare("UPDATE sf_projects SET updated_at = ? WHERE project_id = ?").run(now, projectId);
    });

    const row = this.db.prepare("SELECT * FROM sf_docs WHERE doc_id = ?").get(docId)!;
    return mapDocRow(row);
  }

  readDocContent(docId: string): { readonly doc: DocRecordView; readonly content: string } | null {
    const row = this.db.prepare("SELECT * FROM sf_docs WHERE doc_id = ?").get(docId);
    if (!row) return null;
    const doc = mapDocRow(row);
    const content = this.files.readText(doc.path) ?? "";
    return { doc, content };
  }

  updateStreamWeight(projectKey: string, streamId: string, weight: number, updatedBy: string): boolean {
    const proj = this.db.prepare("SELECT project_id FROM sf_projects WHERE key = ? OR project_id = ?").get(projectKey, projectKey);
    if (!proj) return false;
    const projectId = String(proj.project_id);
    const stream = this.db
      .prepare("SELECT stream_id FROM sf_streams WHERE stream_id = ? AND project_id = ?")
      .get(streamId, projectId);
    if (!stream) return false;

    this.db
      .prepare(
        `INSERT INTO sf_stream_progress_weights (project_id, stream_id, progress_weight, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, stream_id) DO UPDATE SET
           progress_weight = excluded.progress_weight,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
      )
      .run(projectId, streamId, weight, nowIso(), updatedBy);
    return true;
  }

  /**
   * Single source of truth for matching a local `cwd` against active project/stream roots
   * (`sf_project_roots` + legacy `sf_projects.root_path`) using longest-prefix win.
   */
  resolveProjectByCwd(
    cwd: string | null | undefined,
  ): { readonly projectId: string; readonly streamId: string | null } | null {
    if (typeof cwd !== "string" || cwd.trim().length === 0) return null;
    const multiRoots = this.db
      .prepare(
        `SELECT r.project_id, r.stream_id, r.path
         FROM sf_project_roots r
         JOIN sf_projects p ON p.project_id = r.project_id
         WHERE p.status <> 'archived'`,
      )
      .all()
      .map((r) => ({
        projectId: String(r.project_id),
        streamId: strOrNull(r.stream_id),
        path: String(r.path),
      }));
    const legacyRoots = this.db
      .prepare("SELECT project_id, root_path FROM sf_projects WHERE root_path IS NOT NULL AND status <> 'archived'")
      .all()
      .map((r) => ({ projectId: String(r.project_id), streamId: null, path: String(r.root_path) }));
    return matchProjectRootByCwd([...multiRoots, ...legacyRoots], cwd);
  }

  upsertSession(input: UpsertSessionInput): SessionView {
    const now = nowIso();
    const sessionUid = inImmediateTx(this.db, () => {
      const existing = this.db
        .prepare("SELECT * FROM sf_sessions WHERE host = ? AND session_id = ?")
        .get(input.host, input.sessionId);

      // Distinguish `undefined` (keep existing) from explicit `null` (clear binding) so PM sessions can detach streamId.
      const hasExplicitProject = input.projectId !== undefined;
      const hasExplicitStream = input.streamId !== undefined;
      // Persistent session key: undefined keeps the stored value; explicit null clears it.
      const hasExplicitSessionKey = input.sessionKey !== undefined;
      const sessionKey: string | null = hasExplicitSessionKey
        ? (input.sessionKey ?? null)
        : (existing?.session_key ? String(existing.session_key) : null);
      let projectId: string | null = hasExplicitProject
        ? (input.projectId ?? null)
        : (existing?.project_id ? String(existing.project_id) : null);
      let streamId: string | null = hasExplicitStream
        ? (input.streamId ?? null)
        : (existing?.stream_id ? String(existing.stream_id) : null);
      if (hasExplicitProject && projectId === null && !hasExplicitStream) {
        streamId = null;
      }
      // v3.1 P1-1: a retired role session (closed + role-retirement reason, no active membership)
      // is a local tombstone. cwd auto-adoption must not silently reattach it to its old project;
      // an explicit projectId (or an active membership binding) is the only legal reattachment.
      const retiredTombstone =
        !!existing
        && String(existing.status) === "closed"
        && isRoleRetirementCloseReason(existing.close_reason)
        && !this.hasActiveMembershipForSessionUid(String(existing.session_uid));
      // v2.8: 子代理会话永不按 cwd 自动吸进项目（显式 projectId 语义保留）。
      if (
        !input.skipAutoMatch
        && !hasExplicitProject
        && !projectId
        && !retiredTombstone
        && input.cwd
        && input.host !== "subagent"
        && sessionKey !== DAILY_FLAGSHIP_SESSION_KEY
      ) {
        const matched = this.resolveProjectByCwd(input.cwd);
        if (matched) {
          projectId = matched.projectId;
          if (!hasExplicitStream && !streamId && matched.streamId) streamId = matched.streamId;
        }
      }

      // Resolve botId: explicit > existing > flagship main-brain BOT (never null!)
      let botId = input.botId ?? (existing?.bot_id ? String(existing.bot_id) : null);
      if (!botId) {
        const flagship = this.getFlagshipBot();
        if (!flagship) {
          // Bootstrap a clean flagship main-brain bot on brand-new empty DB
          const newBotId = nextId("bot");
          this.db
            .prepare(
              `INSERT INTO sf_bots (bot_id, name, scope_kind, scope_id, status, is_flagship, active_version, avoid_frozen, created_by, created_at)
               VALUES (?, '超级肥鱼', 'org', 'org:default', 'active', 1, 1, 0, 'system', ?)`,
            )
            .run(newBotId, now);
          botId = newBotId;
        } else {
          botId = flagship.botId;
        }
      }

      const status = input.status ?? (existing ? String(existing.status) : "active");
      const existingStatus = existing ? String(existing.status) : null;
      const existingCloseReason =
        existing && existing.close_reason !== null && existing.close_reason !== undefined
          ? String(existing.close_reason)
          : null;
      const closedState = status === "closed" || status === "lost";
      // v3.1 P1-1a: a non-retirement close (notably `session_disposed`, reported when DSH stops
      // an unarchived/failed-archive session) must never erase the role-retirement reason on an
      // unbound tombstone; otherwise the next sync no longer recognizes it as retired and can
      // re-adopt it by cwd. A role-retirement reason may still replace another retirement reason.
      let effectiveCloseReason: string | null;
      if (!closedState) {
        // Explicit revival / reactivation (or host sync of an actively re-bound session)
        // removes the local tombstone markers. `closed_at`/`close_reason` belong to the old life.
        effectiveCloseReason = null;
      } else if (input.closeReason !== undefined && input.closeReason !== null) {
        const nextReason = String(input.closeReason);
        effectiveCloseReason =
          retiredTombstone && !isRoleRetirementCloseReason(nextReason)
            ? existingCloseReason
            : nextReason;
      } else {
        effectiveCloseReason =
          existing && (existingStatus === "closed" || existingStatus === "lost")
            ? existingCloseReason
            : null;
      }
      const closedAt = closedState ? now : null;

      if (existing) {
        const uid = String(existing.session_uid);
        this.db
          .prepare(
            `UPDATE sf_sessions SET
               bot_id = ?,
               project_id = ?,
               stream_id = ?,
               session_key = ?,
               cwd = COALESCE(?, cwd),
               title = COALESCE(?, title),
               status = ?,
               last_seen_at = ?,
               closed_at = ?,
               close_reason = ?
             WHERE session_uid = ?`,
          )
          .run(
            botId,
            projectId,
            streamId,
            sessionKey,
            input.cwd ?? null,
            input.title ?? null,
            status,
            now,
            closedAt,
            effectiveCloseReason,
            uid,
          );
        if (input.host === "dsh") {
          this.db
            .prepare("UPDATE sf_timeline_links SET session_uid = ? WHERE dsh_session_id = ? AND session_uid IS NULL")
            .run(uid, input.sessionId);
          this.refreshSessionTimelineSummary(uid, now);
        }
        return uid;
      }

      const newUid = nextId("session");
      this.db
        .prepare(
          `INSERT INTO sf_sessions
           (session_uid, host, session_id, session_key, bot_id, project_id, stream_id, parent_session_uid, cwd, title, status, opened_at, last_seen_at, closed_at, close_reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          newUid,
          input.host,
          input.sessionId,
          sessionKey,
          botId,
          projectId,
          streamId ?? null,
          input.parentSessionUid ?? null,
          input.cwd ?? null,
          input.title ?? null,
          status,
          now,
          now,
          closedAt,
          effectiveCloseReason,
        );
      if (input.host === "dsh") {
        this.db
          .prepare("UPDATE sf_timeline_links SET session_uid = ? WHERE dsh_session_id = ? AND session_uid IS NULL")
          .run(newUid, input.sessionId);
        this.refreshSessionTimelineSummary(newUid, now);
      }
      return newUid;
    });

    return this.getSessionByUid(sessionUid)!;
  }

  /** v3.1 P1-1: whether any active project membership currently binds this session. */
  private hasActiveMembershipForSessionUid(sessionUid: string): boolean {
    if (!sessionUid) return false;
    try {
      const row = this.db
        .prepare("SELECT 1 AS hit FROM sf_project_memberships WHERE session_uid = ? AND status = 'active' LIMIT 1")
        .get(sessionUid);
      return !!row;
    } catch {
      return false;
    }
  }

  getSessionByUid(sessionUid: string): SessionView | null {
    const row = this.db
      .prepare(
        `SELECT s.*, b.name AS bot_name, p.key AS project_key
         FROM sf_sessions s
         LEFT JOIN sf_bots b ON b.bot_id = s.bot_id
         LEFT JOIN sf_projects p ON p.project_id = s.project_id
         WHERE s.session_uid = ?`,
      )
      .get(sessionUid);
    return row ? mapSessionRow(row) : null;
  }

  getSessionByHostId(host: string, hostSessionId: string): SessionView | null {
    const row = this.db
      .prepare(
        `SELECT s.*, b.name AS bot_name, p.key AS project_key
         FROM sf_sessions s
         LEFT JOIN sf_bots b ON b.bot_id = s.bot_id
         LEFT JOIN sf_projects p ON p.project_id = s.project_id
         WHERE s.host = ? AND s.session_id = ?`,
      )
      .get(host, hostSessionId);
    return row ? mapSessionRow(row) : null;
  }

  getHostSessionIdByUid(sessionUid: string): string | null {
    const row = this.db
      .prepare("SELECT session_id FROM sf_sessions WHERE session_uid = ? LIMIT 1")
      .get(sessionUid);
    return row && row.session_id !== null && row.session_id !== undefined ? String(row.session_id) : null;
  }

  /**
   * v2.8 会话身份分级：把 DSH 侧栏的「已归档 / 空壳」状态镜像到 `sf_sessions` 的两列。
   * 只作用于根会话行（`host='dsh'`），`undefined` 表示保留原值。返回是否命中行。
   */
  markSessionHostFlags(
    hostSessionId: string,
    flags: { readonly archived?: boolean; readonly blank?: boolean },
  ): boolean {
    const archived = flags.archived === undefined ? null : flags.archived ? 1 : 0;
    const blank = flags.blank === undefined ? null : flags.blank ? 1 : 0;
    const res = this.db
      .prepare(
        `UPDATE sf_sessions
            SET host_archived = COALESCE(?, host_archived),
                host_blank = COALESCE(?, host_blank)
          WHERE host = 'dsh' AND session_id = ?`,
      )
      .run(archived, blank, hostSessionId);
    return Number(res.changes ?? 0) > 0;
  }

  listSessions(filter?: { readonly projectId?: string | null; readonly unassignedOnly?: boolean }): readonly SessionView[] {
    let sql = `SELECT s.*, b.name AS bot_name, p.key AS project_key
               FROM sf_sessions s
               LEFT JOIN sf_bots b ON b.bot_id = s.bot_id
               LEFT JOIN sf_projects p ON p.project_id = s.project_id
               WHERE ${VISIBLE_ROOT_SESSION_SQL}`;
    const params: unknown[] = [];
    if (filter?.unassignedOnly) {
      sql += " AND s.project_id IS NULL";
    } else if (filter?.projectId) {
      sql += " AND s.project_id = ?";
      params.push(filter.projectId);
    }
    sql += " ORDER BY CASE s.status WHEN 'active' THEN 0 WHEN 'opening' THEN 1 WHEN 'idle' THEN 2 ELSE 3 END, COALESCE(s.last_seen_at, s.opened_at) DESC LIMIT 100";
    return this.db.prepare(sql).all(...params).map(mapSessionRow);
  }

  listSessionsByBot(botId: string): readonly SessionView[] {
    const rows = this.db
      .prepare(
        `SELECT s.*, b.name AS bot_name, p.key AS project_key
         FROM sf_sessions s
         LEFT JOIN sf_bots b ON b.bot_id = s.bot_id
         LEFT JOIN sf_projects p ON p.project_id = s.project_id
         WHERE s.bot_id = ? AND ${VISIBLE_ROOT_SESSION_SQL}
         ORDER BY COALESCE(s.last_seen_at, s.opened_at) DESC`,
      )
      .all(botId);
    return rows.map(mapSessionRow);
  }

  /**
   * v2.10 steering links: batch lookup by internal session uid(s) and/or DSH host session id(s).
   * Deliberately does NOT apply the visible-root filter (archived / removed-from-project rows are
   * needed to report `available:false` instead of silently losing the historical conversation).
   */
  listSessionsForLinks(query: { readonly sessionUids?: readonly string[]; readonly hostSessionIds?: readonly string[] }): readonly SessionView[] {
    const uids = Array.from(new Set((query.sessionUids ?? []).filter((x): x is string => typeof x === "string" && x.length > 0)));
    const hostIds = Array.from(new Set((query.hostSessionIds ?? []).filter((x): x is string => typeof x === "string" && x.length > 0)));
    if (!uids.length && !hostIds.length) return [];
    const clauses: string[] = [];
    const params: string[] = [];
    if (uids.length) {
      clauses.push(`s.session_uid IN (${uids.map(() => "?").join(",")})`);
      params.push(...uids);
    }
    if (hostIds.length) {
      clauses.push(`(s.host = 'dsh' AND s.session_id IN (${hostIds.map(() => "?").join(",")}))`);
      params.push(...hostIds);
    }
    const rows = this.db
      .prepare(
        `SELECT s.*, b.name AS bot_name, p.key AS project_key
         FROM sf_sessions s
         LEFT JOIN sf_bots b ON b.bot_id = s.bot_id
         LEFT JOIN sf_projects p ON p.project_id = s.project_id
         WHERE ${clauses.join(" OR ")}`,
      )
      .all(...params);
    return rows.map(mapSessionRow);
  }

  claimSessionToProject(sessionUid: string, projectId: string, streamId?: string | null): SessionView | null {
    const ok = inImmediateTx(this.db, () => {
      const sess = this.db.prepare("SELECT session_uid FROM sf_sessions WHERE session_uid = ?").get(sessionUid);
      const proj = this.db.prepare("SELECT project_id, status FROM sf_projects WHERE project_id = ?").get(projectId);
      if (!sess || !proj) return false;
      if (String(proj.status) === "archived") {
        throw new Error("PROJECT_ARCHIVED: 不能将会话归属到已归档的项目，请先恢复项目状态或选择其他项目");
      }
      const normalizedStreamId = streamId && streamId.trim().length > 0 ? streamId.trim() : null;
      if (normalizedStreamId) {
        // v3.1 — a session bound to an active PM membership is project-level (`stream_id = NULL`)
        // and may never be assigned to a workstream. Ordinary/unbound sessions keep the old behavior.
        const pmBound = this.db
          .prepare(
            "SELECT membership_id FROM sf_project_memberships WHERE session_uid = ? AND role = 'pm' AND status = 'active' LIMIT 1",
          )
          .get(sessionUid);
        if (pmBound) {
          throw new Error("PM_SESSION_STREAM_FORBIDDEN: 项目经理（PM）绑定的会话属于项目级，不挂工作线，不能设置 streamId");
        }
      }
      if (normalizedStreamId) {
        const st = this.db
          .prepare("SELECT stream_id FROM sf_streams WHERE stream_id = ? AND project_id = ?")
          .get(normalizedStreamId, projectId);
        if (!st) {
          throw new Error("INVALID_STREAM: 所选工作线不属于目标项目");
        }
      }
      // A session bound to an active seat may not be re-owned here: its project and stream are
      // determined by the seat (membership). Only an exact no-op (same project + same stream) is
      // allowed; any other claim would leave the seat pointing at a session owned elsewhere.
      const seatBound = this.db
        .prepare(
          `SELECT membership_id, project_id, stream_id, role FROM sf_project_memberships
           WHERE session_uid = ? AND status = 'active' ORDER BY created_at ASC, membership_id ASC`,
        )
        .all(sessionUid);
      for (const seat of seatBound) {
        const seatProject = String(seat.project_id);
        const seatStream = seat.stream_id === null || seat.stream_id === undefined ? null : String(seat.stream_id);
        if (seatProject !== projectId) {
          throw new Error(
            `SESSION_ROLE_BOUND: 会话已绑定岗位 ${String(seat.membership_id)}（${String(seat.role)}）且属于其他项目，请先在花名册中移出或改绑该岗位`,
          );
        }
        if (seatStream !== normalizedStreamId) {
          throw new Error(
            `SESSION_ROLE_BOUND: 会话已绑定岗位 ${String(seat.membership_id)}（${String(seat.role)}），其工作线由花名册决定，不能在此改派；请先在花名册中改绑或移出该岗位`,
          );
        }
      }
      const now = nowIso();
      this.db
        .prepare("UPDATE sf_sessions SET project_id = ?, stream_id = ?, last_seen_at = ? WHERE session_uid = ?")
        .run(projectId, normalizedStreamId, now, sessionUid);
      this.db
        .prepare("UPDATE sf_session_presence SET project_id = ?, updated_at = ? WHERE session_uid = ?")
        .run(projectId, now, sessionUid);
      return true;
    });
    return ok ? this.getSessionByUid(sessionUid) : null;
  }

  /** v3.1 compensation helper: hard-deletes a just-created stream when leader provisioning fails. */
  deleteStream(projectKey: string, streamId: string): boolean {
    return inImmediateTx(this.db, () => {
      const proj = this.db.prepare("SELECT project_id FROM sf_projects WHERE key = ? OR project_id = ?").get(projectKey, projectKey);
      if (!proj) return false;
      const pid = String(proj.project_id);
      const row = this.db.prepare("SELECT stream_id FROM sf_streams WHERE stream_id = ? AND project_id = ?").get(streamId, pid);
      if (!row) return false;
      // Memberships have stream_id ON DELETE SET NULL, but the leader role CHECK forbids a
      // NULL stream and active-slot uniqueness rejects project-level duplicates. Remove every
      // membership scoped to this deleted stream (including historical inactive leaders) first;
      // dropping these rows also releases runtime_node_id. Question tickets keep their history
      // but lose only the stream binding (same SET NULL semantics as the FK).
      this.db
        .prepare(
          `DELETE FROM sf_station_tasks
           WHERE membership_id IN (
             SELECT membership_id FROM sf_project_memberships WHERE project_id = ? AND stream_id = ?
           )`,
        )
        .run(pid, streamId);
      this.db.prepare("DELETE FROM sf_project_memberships WHERE project_id = ? AND stream_id = ?").run(pid, streamId);
      this.db.prepare("UPDATE sf_question_tickets SET stream_id = NULL WHERE stream_id = ?").run(streamId);
      this.db.prepare("UPDATE sf_sessions SET stream_id = NULL, last_seen_at = ? WHERE stream_id = ?").run(nowIso(), streamId);
      this.db.prepare("UPDATE sf_project_roots SET stream_id = NULL WHERE stream_id = ?").run(streamId);
      this.db.prepare("DELETE FROM sf_stream_progress_weights WHERE stream_id = ?").run(streamId);
      this.db.prepare("DELETE FROM sf_streams WHERE stream_id = ? AND project_id = ?").run(streamId, pid);
      return true;
    });
  }

  unclaimSessionFromProject(sessionUid: string): SessionView | null {
    const ok = inImmediateTx(this.db, () => {
      const sess = this.db.prepare("SELECT session_uid FROM sf_sessions WHERE session_uid = ?").get(sessionUid);
      if (!sess) return false;
      const now = nowIso();
      // Taking a session out of its project also releases every active seat that pins it, and
      // the legacy `sf_streams.leader_session_uid` mirror. Otherwise an active membership would
      // still point at a project-less session and later steering would be routed across projects.
      this.db
        .prepare("UPDATE sf_project_memberships SET session_uid = NULL, updated_at = ? WHERE session_uid = ? AND status = 'active'")
        .run(now, sessionUid);
      this.db
        .prepare("UPDATE sf_streams SET leader_session_uid = NULL WHERE leader_session_uid = ?")
        .run(sessionUid);
      this.db
        .prepare("UPDATE sf_sessions SET project_id = NULL, stream_id = NULL, last_seen_at = ? WHERE session_uid = ?")
        .run(now, sessionUid);
      this.db
        .prepare("UPDATE sf_session_presence SET project_id = NULL, updated_at = ? WHERE session_uid = ?")
        .run(now, sessionUid);
      return true;
    });
    return ok ? this.getSessionByUid(sessionUid) : null;
  }

  switchSessionBot(sessionUid: string, botId: string): SessionView | null {
    const ok = inImmediateTx(this.db, () => {
      const sess = this.db.prepare("SELECT session_uid, bot_id FROM sf_sessions WHERE session_uid = ?").get(sessionUid);
      const bot = this.db
        .prepare("SELECT bot_id FROM sf_bots WHERE bot_id = ? AND status = 'active' AND kind = 'agent'")
        .get(botId);
      if (!sess || !bot) return false;
      const now = nowIso();
      const prevBotId = String(sess.bot_id);
      if (prevBotId !== botId) {
        // Switching the BOT of a seat-bound session would tear `membership.bot_id == session.bot_id`.
        // The roster is the single owner of role seats, so refuse and point there instead of
        // silently leaving a seat pointing at a session of another BOT.
        const seat = this.db
          .prepare(
            `SELECT membership_id, bot_id, role FROM sf_project_memberships
             WHERE session_uid = ? AND status = 'active' ORDER BY created_at ASC, membership_id ASC LIMIT 1`,
          )
          .get(sessionUid);
        if (seat && String(seat.bot_id) !== botId) {
          throw new Error(
            `SESSION_ROLE_BOUND: 该会话已绑定岗位 ${String(seat.membership_id)}（${String(seat.role)}，BOT ${String(seat.bot_id)}），不能在会话归属中直接更换执行 BOT；请先在花名册中移出或改绑该岗位`,
          );
        }
        // Release any active single-writer lock held by this session on the previous BOT
        this.db
          .prepare(
            `UPDATE sf_bot_writers
             SET status = 'transferred_out', released_at = ?, release_reason = ?
             WHERE session_uid = ? AND bot_id = ? AND status = 'active'`,
          )
          .run(now, `session_bot_switched:${botId}`, sessionUid, prevBotId);
      }
      this.db
        .prepare("UPDATE sf_sessions SET bot_id = ?, last_seen_at = ? WHERE session_uid = ?")
        .run(botId, now, sessionUid);
      this.db
        .prepare("UPDATE sf_session_presence SET bot_id = ?, updated_at = ? WHERE session_uid = ?")
        .run(botId, now, sessionUid);
      return true;
    });
    return ok ? this.getSessionByUid(sessionUid) : null;
  }

  upsertTimelineLink(params: {
    readonly dshSessionId: string;
    readonly dshTreeId: string;
    readonly treeTitle: string;
    readonly treeCreatedAt?: string | null;
    readonly treeUpdatedAt?: string | null;
    readonly metrics: TimelineMeasure;
  }): TimelineLinkView {
    const now = nowIso();
    const linkId = nextId("timelineLink");
    const metricsJson = JSON.stringify(params.metrics);

    inImmediateTx(this.db, () => {
      const sess = this.getSessionByHostId("dsh", params.dshSessionId);
      const sessionUid = sess?.sessionUid ?? null;

      this.db
        .prepare(
          `INSERT INTO sf_timeline_links
           (link_id, dsh_session_id, session_uid, dsh_tree_id, tree_title, tree_created_at, tree_updated_at, metrics_json, synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(dsh_session_id, dsh_tree_id) DO UPDATE SET
             session_uid = COALESCE(excluded.session_uid, sf_timeline_links.session_uid),
             tree_title = excluded.tree_title,
             tree_updated_at = excluded.tree_updated_at,
             metrics_json = excluded.metrics_json,
             synced_at = excluded.synced_at`,
        )
        .run(
          linkId,
          params.dshSessionId,
          sessionUid,
          params.dshTreeId,
          params.treeTitle,
          params.treeCreatedAt ?? null,
          params.treeUpdatedAt ?? null,
          metricsJson,
          now,
        );

      if (sessionUid) {
        this.refreshSessionTimelineSummary(sessionUid, now);
      }
      // Timeline progress is project activity: bump the owning project's updated_at inside the
      // same immediate transaction so progress drawers show the true latest progress time.
      // Ordinary sessions without a project never write any project row.
      const projectId = sess?.projectId ?? null;
      if (projectId) {
        this.db
          .prepare("UPDATE sf_projects SET updated_at = ? WHERE project_id = ?")
          .run(now, projectId);
      }
    });

    const row = this.db
      .prepare("SELECT * FROM sf_timeline_links WHERE dsh_session_id = ? AND dsh_tree_id = ?")
      .get(params.dshSessionId, params.dshTreeId)!;
    return this.mapTimelineLinkRow(row);
  }

  /**
   * O-05: remove one DSH timeline tree link and recompute the session summary from the remaining
   * trees. When the last tree is removed the summary becomes the canonical empty measure instead
   * of a stale ghost summary. Returns whether a link row was actually deleted.
   */
  removeTimelineTree(params: { readonly dshSessionId: string; readonly dshTreeId: string }): boolean {
    const now = nowIso();
    return inImmediateTx(this.db, () => {
      const row = this.db
        .prepare("SELECT session_uid FROM sf_timeline_links WHERE dsh_session_id = ? AND dsh_tree_id = ?")
        .get(params.dshSessionId, params.dshTreeId) as { session_uid?: unknown } | undefined;
      if (!row) return false;
      const del = this.db
        .prepare("DELETE FROM sf_timeline_links WHERE dsh_session_id = ? AND dsh_tree_id = ?")
        .run(params.dshSessionId, params.dshTreeId);
      if (Number(del.changes ?? 0) === 0) return false;
      let sessionUid =
        row.session_uid === null || row.session_uid === undefined ? null : String(row.session_uid);
      if (!sessionUid) {
        const sess = this.getSessionByHostId("dsh", params.dshSessionId);
        sessionUid = sess?.sessionUid ?? null;
      }
      if (sessionUid) this.refreshSessionTimelineSummary(sessionUid, now, true);
      return true;
    });
  }

  /**
   * Recompute the session-level summary from every timeline tree currently attached to the
   * session. Keeping this read/aggregation in one helper means both `upsertTimelineLink`
   * (later updates) and `upsertSession` (late registration backfill) use the same definition.
   */
  private refreshSessionTimelineSummary(sessionUid: string, now: string, clearIfEmpty = false): void {
    const rows = this.db
      .prepare("SELECT metrics_json FROM sf_timeline_links WHERE session_uid = ? ORDER BY dsh_tree_id ASC")
      .all(sessionUid);
    if (rows.length === 0) {
      if (!clearIfEmpty) return;
      const empty = aggregateTimelineMeasures([]);
      this.db
        .prepare("UPDATE sf_sessions SET timeline_summary_json = ?, last_seen_at = ? WHERE session_uid = ?")
        .run(JSON.stringify(empty), now, sessionUid);
      return;
    }
    const summary = aggregateTimelineMeasures(rows.map((r) => parseTimelineMeasure(r.metrics_json)));
    this.db
      .prepare("UPDATE sf_sessions SET timeline_summary_json = ?, last_seen_at = ? WHERE session_uid = ?")
      .run(JSON.stringify(summary), now, sessionUid);
  }

  upsertPresence(params: {
    readonly sessionUid: string;
    readonly writeScopes?: readonly string[];
    readonly activeFiles?: readonly string[];
    readonly status?: "active" | "idle" | "ended";
  }): PresenceView | null {
    const ok = inImmediateTx(this.db, () => {
      const sess = this.getSessionByUid(params.sessionUid);
      if (!sess) return false;
      const now = nowIso();
      const existing = this.getPresenceBySession(params.sessionUid);
      const writeScopes = params.writeScopes ?? existing?.writeScopes ?? [];
      const activeFiles = params.activeFiles ?? existing?.activeFiles ?? [];
      const status = params.status ?? existing?.status ?? "active";

      this.db
        .prepare(
          `INSERT INTO sf_session_presence
           (session_uid, project_id, bot_id, write_scopes_json, active_files_json, status, last_activity_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(session_uid) DO UPDATE SET
             project_id = excluded.project_id,
             bot_id = excluded.bot_id,
             write_scopes_json = excluded.write_scopes_json,
             active_files_json = excluded.active_files_json,
             status = excluded.status,
             last_activity_at = excluded.last_activity_at,
             updated_at = excluded.updated_at`,
        )
        .run(
          params.sessionUid,
          sess.projectId,
          sess.botId,
          JSON.stringify([...new Set(writeScopes)]),
          JSON.stringify([...new Set(activeFiles)].slice(-100)),
          status,
          now,
          now,
        );
      return true;
    });
    return ok ? this.getPresenceBySession(params.sessionUid) : null;
  }

  private mapPresenceRow(r: Record<string, unknown>): PresenceView {
    const sessionStatus = String(r.session_status ?? "active") as SessionView["status"];
    const hasPresenceRow = r.presence_status !== null && r.presence_status !== undefined;
    const status: PresenceView["status"] = hasPresenceRow
      ? (String(r.presence_status) as PresenceView["status"])
      : sessionStatus === "active" || sessionStatus === "opening"
        ? "active"
        : sessionStatus === "idle"
          ? "idle"
          : "ended";
    const state: NonNullable<PresenceView["state"]> =
      status === "active" ? "working" : status === "idle" ? "idle" : "ended";
    const lastSeenAt =
      r.session_last_seen_at === null || r.session_last_seen_at === undefined
        ? null
        : String(r.session_last_seen_at);
    const fallbackTs = lastSeenAt ?? String(r.session_opened_at ?? "");
    const lastActivityAt =
      r.presence_last_activity_at !== null && r.presence_last_activity_at !== undefined
        ? String(r.presence_last_activity_at)
        : fallbackTs;
    const updatedAt =
      r.presence_updated_at !== null && r.presence_updated_at !== undefined
        ? String(r.presence_updated_at)
        : fallbackTs;

    return {
      sessionUid: String(r.session_uid),
      hostSessionId: String(r.host_session_id),
      projectId: r.project_id === null || r.project_id === undefined ? null : String(r.project_id),
      botId: String(r.bot_id),
      botName: String(r.bot_name ?? r.bot_id),
      writeScopes: parseJsonSafe<string[]>(r.write_scopes_json, []),
      activeFiles: parseJsonSafe<string[]>(r.active_files_json, []),
      status,
      state,
      lastActivityAt,
      updatedAt,
      sessionStatus,
      lastSeenAt,
      sessionTitle:
        r.session_title === null || r.session_title === undefined ? null : String(r.session_title),
      cwd: r.session_cwd === null || r.session_cwd === undefined ? null : String(r.session_cwd),
    };
  }

  getPresenceBySession(sessionUid: string): PresenceView | null {
    const r = this.db
      .prepare(
        `SELECT pr.session_uid, s.session_id AS host_session_id, pr.project_id, pr.bot_id,
                b.name AS bot_name, pr.write_scopes_json, pr.active_files_json,
                pr.status AS presence_status, pr.last_activity_at AS presence_last_activity_at,
                pr.updated_at AS presence_updated_at,
                s.status AS session_status, s.last_seen_at AS session_last_seen_at,
                s.opened_at AS session_opened_at, s.title AS session_title, s.cwd AS session_cwd
         FROM sf_session_presence pr
         JOIN sf_sessions s ON s.session_uid = pr.session_uid
         LEFT JOIN sf_bots b ON b.bot_id = pr.bot_id
         WHERE pr.session_uid = ?`,
      )
      .get(sessionUid);
    if (!r) return null;
    return this.mapPresenceRow(r);
  }

  listPresence(projectId?: string | null): readonly PresenceView[] {
    const cleanProjectId = typeof projectId === "string" && projectId.trim().length > 0 ? projectId.trim() : null;
    const baseSelect = `SELECT s.session_uid,
                s.session_id AS host_session_id,
                COALESCE(pr.project_id, s.project_id) AS project_id,
                COALESCE(pr.bot_id, s.bot_id) AS bot_id,
                b.name AS bot_name,
                pr.write_scopes_json,
                pr.active_files_json,
                pr.status AS presence_status,
                pr.last_activity_at AS presence_last_activity_at,
                pr.updated_at AS presence_updated_at,
                s.status AS session_status,
                s.last_seen_at AS session_last_seen_at,
                s.opened_at AS session_opened_at,
                s.title AS session_title,
                s.cwd AS session_cwd
         FROM sf_sessions s
         LEFT JOIN sf_session_presence pr ON pr.session_uid = s.session_uid
         LEFT JOIN sf_bots b ON b.bot_id = COALESCE(pr.bot_id, s.bot_id)`;
    const orderClause = `ORDER BY CASE COALESCE(
           pr.status,
           CASE WHEN s.status IN ('opening', 'active') THEN 'active'
                WHEN s.status = 'idle' THEN 'idle'
                ELSE 'ended' END
         ) WHEN 'active' THEN 0 WHEN 'idle' THEN 1 ELSE 2 END ASC,
         COALESCE(pr.updated_at, s.last_seen_at, s.opened_at) DESC`;
    const sql = cleanProjectId
      ? `${baseSelect}
         WHERE (s.status IN ('opening', 'active', 'idle') OR pr.session_uid IS NOT NULL)
           AND ${VISIBLE_ROOT_SESSION_SQL}
           AND COALESCE(pr.project_id, s.project_id) = ?
         ${orderClause}`
      : `${baseSelect}
         WHERE (s.status IN ('opening', 'active', 'idle') OR pr.session_uid IS NOT NULL)
           AND ${VISIBLE_ROOT_SESSION_SQL}
         ${orderClause} LIMIT 100`;
    const rows = cleanProjectId ? this.db.prepare(sql).all(cleanProjectId) : this.db.prepare(sql).all();
    return rows.map((r) => this.mapPresenceRow(r));
  }

  createRoom(projectId: string | null, name: string, topic: string, createdBy: string): RoomView {
    const roomId = nextId("room");
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO sf_rooms (room_id, project_id, name, topic, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .run(roomId, projectId, name.trim(), topic.trim(), createdBy, now, now);
    return {
      roomId,
      projectId,
      name: name.trim(),
      topic: topic.trim(),
      status: "active",
      messageCount: 0,
      lastMessageAt: null,
      createdBy,
      createdAt: now,
    };
  }

  listRooms(projectId?: string | null): readonly RoomView[] {
    const sql = projectId
      ? `SELECT r.*,
                (SELECT count(*) FROM sf_room_messages m WHERE m.room_id = r.room_id) AS msg_count,
                (SELECT MAX(m.created_at) FROM sf_room_messages m WHERE m.room_id = r.room_id) AS last_msg_at
         FROM sf_rooms r
         WHERE r.project_id = ?
         ORDER BY COALESCE(last_msg_at, r.created_at) DESC`
      : `SELECT r.*,
                (SELECT count(*) FROM sf_room_messages m WHERE m.room_id = r.room_id) AS msg_count,
                (SELECT MAX(m.created_at) FROM sf_room_messages m WHERE m.room_id = r.room_id) AS last_msg_at
         FROM sf_rooms r
         ORDER BY COALESCE(last_msg_at, r.created_at) DESC LIMIT 50`;
    const rows = projectId ? this.db.prepare(sql).all(projectId) : this.db.prepare(sql).all();
    return rows.map((r) => ({
      roomId: String(r.room_id),
      projectId: r.project_id === null ? null : String(r.project_id),
      name: String(r.name),
      topic: String(r.topic ?? ""),
      status: String(r.status) as "active" | "archived",
      messageCount: Number(r.msg_count ?? 0),
      lastMessageAt: r.last_msg_at === null || r.last_msg_at === undefined ? null : String(r.last_msg_at),
      createdBy: String(r.created_by),
      createdAt: String(r.created_at),
    }));
  }

  getRoomById(roomId: string): RoomView | null {
    const r = this.db
      .prepare(
        `SELECT r.*,
                (SELECT count(*) FROM sf_room_messages m WHERE m.room_id = r.room_id) AS msg_count,
                (SELECT MAX(m.created_at) FROM sf_room_messages m WHERE m.room_id = r.room_id) AS last_msg_at
         FROM sf_rooms r
         WHERE r.room_id = ?`,
      )
      .get(roomId);
    if (!r) return null;
    return {
      roomId: String(r.room_id),
      projectId: r.project_id === null || r.project_id === undefined ? null : String(r.project_id),
      name: String(r.name),
      topic: String(r.topic ?? ""),
      status: String(r.status) as "active" | "archived",
      messageCount: Number(r.msg_count ?? 0),
      lastMessageAt: r.last_msg_at === null || r.last_msg_at === undefined ? null : String(r.last_msg_at),
      createdBy: String(r.created_by),
      createdAt: String(r.created_at),
    };
  }

  postRoomMessage(input: PostRoomMessageInput): RoomMessageView | null {
    const messageId = nextId("roomMessage");
    const now = nowIso();
    const kind = input.kind ?? "broadcast";
    const refs = input.refs ?? [];
    const threadId = input.threadId && input.threadId.trim().length > 0 ? input.threadId.trim() : null;
    const rawHop = typeof input.hopCount === "number" && Number.isFinite(input.hopCount) ? Math.floor(input.hopCount) : 0;
    const hopCount = Math.max(0, Math.min(16, rawHop));
    const mentions = Array.isArray(input.mentions)
      ? [...new Set(input.mentions.map((m) => String(m).trim()).filter((m) => m.length > 0))]
      : [];
    const deliveryStatus: RoomMessageDeliveryStatus = input.deliveryStatus ?? "recorded";
    const deliveryDetail: Record<string, unknown> = input.deliveryDetail ?? {};
    const attachments = Array.isArray(input.attachments) ? input.attachments : [];
    const posted = inImmediateTx(this.db, () => {
      const room = this.db.prepare("SELECT room_id FROM sf_rooms WHERE room_id = ?").get(input.roomId);
      if (!room) return false;
      this.db
        .prepare(
          `INSERT INTO sf_room_messages
           (message_id, room_id, session_uid, bot_id, actor, kind, body, refs_json,
            attachments_json, thread_id, hop_count, mentions_json, delivery_status,
            delivery_detail_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          messageId,
          input.roomId,
          input.sessionUid ?? null,
          input.botId ?? null,
          input.actor,
          kind,
          input.body.trim(),
          JSON.stringify(refs),
          JSON.stringify(attachments),
          threadId,
          hopCount,
          JSON.stringify(mentions),
          deliveryStatus,
          JSON.stringify(deliveryDetail),
          now,
        );
      this.db.prepare("UPDATE sf_rooms SET updated_at = ? WHERE room_id = ?").run(now, input.roomId);
      return true;
    });
    if (!posted) return null;

    const botRow = input.botId
      ? this.db.prepare("SELECT name FROM sf_bots WHERE bot_id = ?").get(input.botId)
      : undefined;
    return {
      messageId,
      roomId: input.roomId,
      sessionUid: input.sessionUid ?? null,
      botId: input.botId ?? null,
      botName: botRow ? String(botRow.name) : null,
      actor: input.actor,
      kind,
      body: input.body.trim(),
      refs,
      attachments,
      threadId,
      hopCount,
      mentions,
      deliveryStatus,
      deliveryDetail,
      createdAt: now,
    };
  }

  listRoomMessages(
    roomId: string,
    limit: number = 60,
    options?: { readonly threadId?: string | null },
  ): readonly RoomMessageView[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(limit)));
    const threadFilter = options?.threadId && options.threadId.trim().length > 0 ? options.threadId.trim() : null;
    const rows = threadFilter
      ? this.db
          .prepare(
            `SELECT m.*, b.name AS bot_name
             FROM sf_room_messages m
             LEFT JOIN sf_bots b ON b.bot_id = m.bot_id
             WHERE m.room_id = ? AND (m.thread_id = ? OR m.message_id = ?)
             ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`,
          )
          .all(roomId, threadFilter, threadFilter, clamped)
      : this.db
          .prepare(
            `SELECT m.*, b.name AS bot_name
             FROM sf_room_messages m
             LEFT JOIN sf_bots b ON b.bot_id = m.bot_id
             WHERE m.room_id = ?
             ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`,
          )
          .all(roomId, clamped);
    return rows.reverse().map((r) => mapRoomMessageRow(r));
  }

  /**
   * Wave2 outbox startup reconciliation: room messages that were committed with
   * `delivery_status='pending'` but whose `dispatch_steering_message` effect never ran (crash
   * between the transaction commit and the outbox flush). `createdBefore` limits the scan to rows
   * created before this host instance booted, so in-process messages are never double-dispatched.
   */
  listPendingRoomMessages(limit: number = 20, createdBefore?: string): readonly RoomMessageView[] {
    const clamped = Math.max(1, Math.min(100, Math.floor(limit)));
    const before = typeof createdBefore === "string" && createdBefore.trim().length > 0
      ? createdBefore.trim()
      : null;
    const baseSql =
      `SELECT m.*, b.name AS bot_name
       FROM sf_room_messages m
       LEFT JOIN sf_bots b ON b.bot_id = m.bot_id
       WHERE m.delivery_status = 'pending'`;
    const rows = before
      ? this.db
          .prepare(`${baseSql} AND m.created_at < ? ORDER BY m.created_at ASC, m.rowid ASC LIMIT ?`)
          .all(before, clamped)
      : this.db
          .prepare(`${baseSql} ORDER BY m.created_at ASC, m.rowid ASC LIMIT ?`)
          .all(clamped);
    return rows.map((r) => mapRoomMessageRow(r));
  }

  /**
   * Full-room SQL aggregation for bounded steering hop enforcement (ZERO LIMIT 50 window).
   * Mirrors `isHumanResetMessage` and `countsTowardBotRelayStreak` 1-to-1 in SQLite.
   */
  getRoomSteeringHopStats(
    roomId: string,
    threadId?: string | null,
    beforeMessageId?: string | null,
  ): RoomSteeringHopStats {
    const cleanThreadId = typeof threadId === "string" && threadId.trim().length > 0 ? threadId.trim() : null;
    const cleanBeforeId =
      typeof beforeMessageId === "string" && beforeMessageId.trim().length > 0 ? beforeMessageId.trim() : null;

    let cutoffRowid: number | null = null;
    if (cleanBeforeId) {
      const cutoffRow = this.db
        .prepare("SELECT rowid AS rid FROM sf_room_messages WHERE room_id = ? AND message_id = ?")
        .get(roomId, cleanBeforeId);
      if (cutoffRow && cutoffRow.rid !== null && cutoffRow.rid !== undefined) {
        cutoffRowid = Number(cutoffRow.rid);
      }
    }

    const rawOriginExpr = `CASE WHEN json_valid(delivery_detail_json) AND json_type(delivery_detail_json, '$.senderOrigin') = 'text' THEN lower(trim(json_extract(delivery_detail_json, '$.senderOrigin'))) ELSE NULL END`;
    const safeMentionsJsonExpr = `CASE WHEN json_valid(mentions_json) AND json_type(mentions_json) = 'array' THEN mentions_json ELSE '[]' END`;

    const humanResetCond = `(
      bot_id IS NULL
      AND session_uid IS NULL
      AND COALESCE(hop_count, 0) = 0
      AND (
        ${rawOriginExpr} = 'human_owner'
        OR (
          ${rawOriginExpr} IS NULL
          AND (trim(actor) = 'owner' OR lower(trim(actor)) LIKE 'human:%')
        )
      )
    )`;

    const botCountableCond = `(
      NOT ${humanResetCond}
      AND COALESCE(${rawOriginExpr}, '') <> 'system'
      AND NOT (
        COALESCE(NULLIF(delivery_status, ''), 'recorded') = 'recorded'
        AND (
          EXISTS (SELECT 1 FROM json_each(${safeMentionsJsonExpr}) WHERE value = 'none' AND type = 'text')
          OR (
            json_array_length(${safeMentionsJsonExpr}) = 0
            AND COALESCE(hop_count, 0) = 0
          )
        )
      )
    )`;

    const cutoffSql = cutoffRowid !== null ? " AND rowid < ?" : "";
    const cutoffArgs = cutoffRowid !== null ? [cutoffRowid] : [];

    // 1. Room-level full-table aggregation (no LIMIT!)
    const lastRoomHumanRow = this.db
      .prepare(`SELECT COALESCE(MAX(rowid), 0) AS last_rid FROM sf_room_messages WHERE room_id = ?${cutoffSql} AND ${humanResetCond}`)
      .get(roomId, ...cutoffArgs);
    const lastRoomHumanRid = Number(lastRoomHumanRow?.last_rid ?? 0);

    const roomStatsRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt, COALESCE(MAX(hop_count), 0) AS max_hop
         FROM sf_room_messages
         WHERE room_id = ? AND rowid > ?${cutoffSql} AND ${botCountableCond}`,
      )
      .get(roomId, lastRoomHumanRid, ...cutoffArgs);
    const roomBotStreak = Number(roomStatsRow?.cnt ?? 0);
    const roomMaxHop = Number(roomStatsRow?.max_hop ?? 0);

    // 2. Thread-level full-table aggregation (no LIMIT!)
    let threadBotStreak = 0;
    let threadMaxHop = 0;
    if (cleanThreadId) {
      const lastThreadHumanRow = this.db
        .prepare(
          `SELECT COALESCE(MAX(rowid), 0) AS last_rid
           FROM sf_room_messages
           WHERE room_id = ? AND (thread_id = ? OR message_id = ?)${cutoffSql} AND ${humanResetCond}`,
        )
        .get(roomId, cleanThreadId, cleanThreadId, ...cutoffArgs);
      const lastThreadHumanRid = Number(lastThreadHumanRow?.last_rid ?? 0);

      const threadStatsRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt, COALESCE(MAX(hop_count), 0) AS max_hop
           FROM sf_room_messages
           WHERE room_id = ? AND (thread_id = ? OR message_id = ?) AND rowid > ?${cutoffSql} AND ${botCountableCond}`,
        )
        .get(roomId, cleanThreadId, cleanThreadId, lastThreadHumanRid, ...cutoffArgs);
      threadBotStreak = Number(threadStatsRow?.cnt ?? 0);
      threadMaxHop = Number(threadStatsRow?.max_hop ?? 0);
    }

    return {
      roomBotStreak,
      roomMaxHop,
      threadBotStreak,
      threadMaxHop,
    };
  }
}
