import { randomUUID } from "node:crypto";
import { nextId, nowIso } from "../domain/ids.ts";
import { appendChainedEventRow, insertAuditRow } from "./ledger-writers.ts";
import { readCorpusTextSafe } from "../domain/redact.ts";
import type {
  N1BotOption, N1CandidateSession, N1FollowEvent, N1OutcomeCreateInput, N1OutcomeItem,
  N1OutcomeVersion, N1ProjectResourceItem, N1ProjectSettings, N1ProjectSummary,
  N1PushPerSession, N1RoleKey, N1SessionBinding,
} from "../shared/stage-n1-contracts.ts";
import { N1_ROLE_LABELS } from "../shared/stage-n1-contracts.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { strOrNull } from "./store-helpers.ts";

export interface N1DispatchTarget {
  uid: string;
  requestId: string;
  status: N1PushPerSession['status'] | null;
}
export interface N1TurnSource { uid: string; seq: number }
export type N1EventInput = Pick<N1FollowEvent, 'kind' | 'text'> & {
  targets?: N1SessionBinding[];
  timecodeSec?: number | null;
  isRevision?: boolean;
  deliveryId?: string;
  source?: N1TurnSource;
  dispatch?: N1DispatchTarget[];
};
type Row = Record<string, unknown>;
const active = `s.host='dsh' AND s.host_archived=0 AND s.status IN ('opening','active','idle')
  AND length(trim(s.session_id))>0`;
const membership = `LEFT JOIN sf_project_memberships m ON m.session_uid=s.session_uid AND m.status='active'
  AND m.project_id=?`;
const bound = `(s.project_id=? OR m.membership_id IS NOT NULL)`;
const versionSelect = `SELECT outcome_id, delivery_id AS id, group_id AS groupId, version_label AS versionLabel,
  kind,title,uri,summary,by_session_uid AS bySessionUid,by_host_session_id AS byHostSessionId,
  by_bot_name AS byBotName,created_at AS createdAt FROM sf_outcome_deliveries`;

/** All N1 persistence shares the migrated control connection. No runtime DDL or shadow ledger. */
export class N1OutcomeStore {
  private readonly db: SqlDatabase;
  constructor(db: SqlDatabase) { this.db = db; }

  tx<T>(fn: () => T): T { return inImmediateTx(this.db, fn); }

  audit(action: string, id: string, automatic = false, denied = false): void {
    insertAuditRow(this.db, {
      actorKind: automatic ? 'system' : denied ? 'panel' : 'human',
      actorId: automatic ? 'n1-turn' : denied ? 'viewer' : 'owner',
      action: `n1.${action}`, targetKind: action.startsWith('outcome.') ? 'outcome' : 'project', targetId: id,
      decision: denied ? 'deny' : 'allow', reason: denied ? 'OWNER_REQUIRED' : automatic ? 'turn_end' : 'owner_action',
      traceId: () => nextId('trace'), onBehalfOf: denied ? null : 'human:owner',
      recordedBy: automatic ? 'session/event' : 'panel:http',
      delegationRef: automatic ? `outcome:${id}` : denied ? null : 'human_gate:owner_panel',
    });
  }

  projects(id?: string): N1ProjectSummary[] {
    const rows = this.db.prepare(`SELECT p.project_id,p.key,p.name,p.status,p.updated_at,
      (SELECT COUNT(DISTINCT s.session_uid) FROM sf_sessions s LEFT JOIN sf_project_memberships m
        ON m.session_uid=s.session_uid AND m.project_id=p.project_id AND m.status='active'
        WHERE s.host='dsh' AND (s.project_id=p.project_id OR m.membership_id IS NOT NULL)) AS sessions,
      COUNT(*) FILTER(WHERE r.status='pending') AS pending, COUNT(*) FILTER(WHERE r.status='running') AS running,
      COUNT(*) FILTER(WHERE r.status='review') AS review, COUNT(*) FILTER(WHERE r.status='blocked') AS blocked,
      COUNT(*) FILTER(WHERE r.status='done') AS done
      FROM sf_projects p LEFT JOIN sf_outcome_requests r ON r.project_id=p.project_id
      WHERE (? IS NULL OR p.project_id=?) GROUP BY p.project_id ORDER BY p.updated_at DESC,p.project_id`)
      .all(id ?? null, id ?? null);
    return rows.map(r => ({ id: String(r.project_id),
      ...(r.key !== null && r.key !== undefined ? { key: String(r.key) } : {}),
      name: String(r.name), archived: r.status === 'archived',
      description: '', updatedAt: strOrNull(r.updated_at), sessionCount: Number(r.sessions),
      outcomeCounts: { pending: Number(r.pending), running: Number(r.running), review: Number(r.review),
        blocked: Number(r.blocked), done: Number(r.done) } }));
  }

  projectName(id: string): string | null {
    return strOrNull(this.db.prepare('SELECT name FROM sf_projects WHERE project_id=?').get(id)?.name);
  }

  projectInfo(id: string) {
    const paths = this.db.prepare(`SELECT root_path AS path FROM sf_projects WHERE project_id=? AND root_path IS NOT NULL
      UNION SELECT path FROM sf_project_roots WHERE project_id=?`).all(id, id);
    const goal = this.db.prepare(`SELECT d.doc_id,d.version FROM sf_docs d JOIN sf_projects p ON p.project_id=?
      WHERE (d.project_id=p.project_id OR (d.project_id IS NULL AND d.scope_kind='project' AND d.scope_id=p.key))
        AND d.status='active' AND d.path LIKE 'docs/projects/%/goal.v%.md' ORDER BY d.version DESC LIMIT 1`).get(id);
    return { rootPaths: paths.map(r => String(r.path)).filter(Boolean), goalId: strOrNull(goal?.doc_id),
      goalVersion: goal ? Number(goal.version) : null };
  }

  /**
   * Artifact bookmarks are projected by ProjectOutcomesService. Never select sealed or credential metadata.
   * G5a-Y8: the list default is the live library only (`state = active`). Callers that need history
   * must ask explicitly with `includeArchived: true` or `state: 'archived'`; every row carries its state.
   */
  resources(id: string, options: { includeArchived?: boolean; state?: string } = {}): Array<N1ProjectResourceItem & { state: string }> {
    const wanted = typeof options.state === 'string' && options.state.trim() ? options.state.trim() : null;
    const stateFilter = wanted !== null ? `AND coalesce(json_extract(i.metadata,'$.state'),'active')=?`
      : options.includeArchived === true ? '' : `AND coalesce(json_extract(i.metadata,'$.state'),'active')='active'`;
    const stmt = this.db.prepare(`SELECT i.id,i.kind,json_extract(i.metadata,'$.title') AS title,
        json_extract(i.metadata,'$.location') AS location,json_extract(i.metadata,'$.note') AS note,
        coalesce(json_extract(i.metadata,'$.state'),'active') AS state
      FROM sf_library_items i JOIN sf_library_projects p ON p.item_id=i.id
      WHERE p.project_id=? AND i.kind IN ('machine','workspace','dependency','document','service','note')
        AND coalesce(json_extract(i.metadata,'$.kind'), i.kind)=i.kind ${stateFilter} ORDER BY i.id`);
    const rows = wanted !== null ? stmt.all(id, wanted) : stmt.all(id);
    return rows.map(r => ({ id: String(r.id), kind: String(r.kind), title: readCorpusTextSafe(String(r.title ?? r.id)),
      location: readCorpusTextSafe(String(r.location ?? '')), note: readCorpusTextSafe(String(r.note ?? '')),
      state: String(r.state ?? 'active') }));
  }

  botOptions(): N1BotOption[] {
    return this.db.prepare(`SELECT b.bot_id,b.name,coalesce(json_extract(v.spec_json,'$.bio'),
      json_extract(v.spec_json,'$.description'),v.when_text) AS description,
      json_extract(v.spec_json,'$.avatarUrl') AS avatar FROM sf_bots b LEFT JOIN sf_bot_versions v
      ON v.bot_id=b.bot_id AND v.version=b.active_version WHERE b.status='active' AND b.kind='agent' ORDER BY b.name,b.bot_id`)
      .all().map(r => ({ botId: String(r.bot_id), name: String(r.name), description: strOrNull(r.description),
        avatarUrl: strOrNull(r.avatar) }));
  }

  devices() {
    return this.db.prepare(`SELECT node_id,name,enabled,last_probe_status FROM sf_runtime_nodes ORDER BY name,node_id`)
      .all().map(r => ({ deviceId: String(r.node_id), label: String(r.name), online: r.enabled === 1 && r.last_probe_status === 'ready' }));
  }

  executorProbes() {
    return this.db.prepare(`SELECT kind, name, last_probe_status FROM sf_executors WHERE enabled=1
      AND kind IN ('cli_codex','cli_claude','cli_custom') ORDER BY last_probe_at DESC`).all();
  }

  candidates(): N1CandidateSession[] {
    return this.db.prepare(`SELECT s.session_id,s.title,s.cwd,s.last_seen_at,s.opened_at FROM sf_sessions s
      WHERE ${active} AND s.parent_session_uid IS NULL AND s.project_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM sf_project_memberships m WHERE m.session_uid=s.session_uid AND m.status='active')
      ORDER BY s.last_seen_at DESC,s.session_uid`).all().map(r => ({ hostSessionId: String(r.session_id),
        title: String(r.title || r.session_id), cwd: String(r.cwd ?? ''), updatedAt: strOrNull(r.last_seen_at ?? r.opened_at) }));
  }

  bindable(hostSessionId: string) {
    const r = this.db.prepare(`SELECT s.session_uid,s.bot_id FROM sf_sessions s WHERE ${active} AND s.session_id=?
      AND s.parent_session_uid IS NULL AND s.project_id IS NULL AND NOT EXISTS
      (SELECT 1 FROM sf_project_memberships m WHERE m.session_uid=s.session_uid AND m.status='active')`).get(hostSessionId);
    return r && { uid: String(r.session_uid), bot: String(r.bot_id) };
  }

  /**
   * 解绑归属只读判定，必须在真实解绑事务内调用。只认真实关系：本项目的 active 席位，或会话
   * project_id 指向本项目；归档镜像（host_archived）与 status 刻意不参与，归档仍可真实解绑。
   * engine.unclaimSessionFromProject 会按 uid 全局清活跃席位、所有项目的 leader 镜像以及
   * session/presence 指针，因此任何属于其他项目的上述引用都必须判为 conflict 并在事务内拒绝，
   * 不能因为先命中本项目就误清他项目。空白/带空白的标识按 trim 规范化后再判定。
   */
  unbindScope(pid: string, uid: string): 'bound_here' | 'bound_elsewhere' | 'unbound' | 'unknown' | 'conflict' {
    const project = pid.trim();
    const sessionUid = uid.trim();
    if (!project || !sessionUid) return 'unknown';
    const session = this.db.prepare('SELECT project_id,stream_id FROM sf_sessions WHERE session_uid=?').get(sessionUid);
    if (!session) return 'unknown';
    const clean = (value: unknown) => value === null || value === undefined ? '' : String(value).trim();
    const projectId = clean(session.project_id);
    const streamId = clean(session.stream_id);
    const seats = this.db.prepare(`SELECT project_id FROM sf_project_memberships
      WHERE session_uid=? AND status='active'`).all(sessionUid).map(row => clean(row.project_id));
    const ownSeat = seats.includes(project);
    const foreignSeat = seats.some(seatProject => seatProject !== project);
    const pointsHere = projectId === project;
    const pointsElsewhere = projectId !== '' && projectId !== project;
    if (!ownSeat && !pointsHere) {
      if (foreignSeat || pointsElsewhere) return 'bound_elsewhere';
      return 'unbound';
    }
    // Everything below is also touched globally by engine.unclaimSessionFromProject.
    if (pointsElsewhere || foreignSeat) return 'conflict';
    const foreignLeader = this.db.prepare(`SELECT 1 AS found FROM sf_streams
      WHERE leader_session_uid=? AND project_id<>? LIMIT 1`).get(sessionUid, project);
    if (foreignLeader) return 'conflict';
    const presence = this.db.prepare('SELECT project_id FROM sf_session_presence WHERE session_uid=?').get(sessionUid);
    const presenceProject = clean(presence?.project_id);
    if (presenceProject !== '' && presenceProject !== project) return 'conflict';
    if (streamId) {
      const stream = this.db.prepare('SELECT project_id FROM sf_streams WHERE stream_id=?').get(streamId);
      if (stream && clean(stream.project_id) !== project) return 'conflict';
    }
    return 'bound_here';
  }

  bindings(pid: string): N1SessionBinding[] {
    return this.db.prepare(`SELECT s.session_id,s.session_uid,s.title AS name,s.status,s.host_archived,
        coalesce(m.bot_id,s.bot_id) AS bot_id,b.name AS bot_name,m.role,m.title,m.membership_id,
        m.stream_id,st.name AS stream_name,c.location_group,c.device_id,c.executor_kind,c.executor_model,c.share_rule
      FROM sf_sessions s ${membership} LEFT JOIN sf_bots b ON b.bot_id=coalesce(m.bot_id,s.bot_id)
      LEFT JOIN sf_streams st ON st.stream_id=m.stream_id
      LEFT JOIN sf_n1_session_exec_config c ON c.project_id=? AND c.session_uid=s.session_uid
      WHERE s.host='dsh' AND ${bound} ORDER BY s.opened_at,s.session_uid`).all(pid, pid, pid).map(r => {
        const role: N1RoleKey = r.role === 'pm' || r.role === 'leader' ? r.role : 'worker';
        return {
          sessionUid: String(r.session_uid), hostSessionId: strOrNull(r.session_id), name: String(r.name || r.session_id),
          status: r.host_archived === 1 ? 'archived' : String(r.status), botId: strOrNull(r.bot_id), botName: strOrNull(r.bot_name),
          ...(r.host_archived === 1 ? { hostArchived: true } : {}),
          membershipId: strOrNull(r.membership_id), roleKey: role, roleLabel: N1_ROLE_LABELS[role], roleTitle: N1_ROLE_LABELS[role],
          streamId: strOrNull(r.stream_id), streamName: strOrNull(r.stream_name),
          locationGroup: (r.location_group ?? 'default') as N1SessionBinding['locationGroup'], deviceId: strOrNull(r.device_id),
          executorKind: (r.executor_kind ?? 'dsh') as N1SessionBinding['executorKind'], executorModel: String(r.executor_model || '默认模型'),
          shareRule: (r.share_rule ?? 'confirm_each') as N1SessionBinding['shareRule'],
        };
      });
  }

  /** Binding epoch is deliberately read at dispatch time and frozen into the execution plan. */
  executionContext(pid: string, uid: string) {
    const row = this.db.prepare(`SELECT m.binding_epoch,coalesce(m.runtime_node_id,b.runtime_node_id) AS device,
        c.session_uid AS configured FROM sf_sessions s ${membership}
      LEFT JOIN sf_bots b ON b.bot_id=coalesce(m.bot_id,s.bot_id)
      LEFT JOIN sf_n1_session_exec_config c ON c.project_id=? AND c.session_uid=s.session_uid
      WHERE s.session_uid=? AND ${bound}`).get(pid, pid, uid, pid);
    if (!row) throw new Error('Session no longer bound');
    return { bindingEpoch: row.binding_epoch == null ? null : Number(row.binding_epoch),
      hasConfig: row.configured != null, defaults: { deviceId: strOrNull(row.device) } };
  }

  /**
   * 执行配置（位置/代理/模型/资料授权）只写 sf_n1_session_exec_config。
   * 岗位（sf_project_memberships.role / stream_id / title）绝不在这里写：
   * 岗位变更走 N1ProjectFollowService 的正式岗位入口（engine.provisionProjectRole / 受约束的座位事务）。
   */
  saveExecConfig(pid: string, config: Pick<N1SessionBinding, 'sessionUid' | 'locationGroup' | 'deviceId' |
    'executorKind' | 'executorModel' | 'shareRule'>): void {
    const c = config;
    // role_title is a legacy NOT NULL column and is no longer read for authority: write an empty string on
    // insert and never update it, so no role-word can leak into any label via this config table.
    this.db.prepare(`INSERT INTO sf_n1_session_exec_config
      (project_id,session_uid,role_title,location_group,device_id,executor_kind,executor_model,share_rule)
      VALUES (?,?,'',?,?,?,?,?) ON CONFLICT(project_id,session_uid) DO UPDATE SET
      location_group=excluded.location_group,device_id=excluded.device_id,executor_kind=excluded.executor_kind,
      executor_model=excluded.executor_model,share_rule=excluded.share_rule`)
      .run(pid, c.sessionUid, c.locationGroup, c.deviceId, c.executorKind, c.executorModel, c.shareRule);
    // Same invalidation semantic as before: an execution configuration change bumps the seat's
    // binding epoch so already-frozen execution plans for the old config cannot be admitted.
    this.db.prepare(`UPDATE sf_project_memberships SET binding_epoch=COALESCE(binding_epoch,0)+1
      WHERE project_id=? AND session_uid=? AND status='active'`).run(pid, c.sessionUid);
  }

  /** Active workline of this project (leader candidates only accept active ones). */
  activeStream(pid: string, streamId: string): { streamId: string; name: string } | null {
    const r = this.db.prepare(`SELECT stream_id, name FROM sf_streams WHERE stream_id=? AND project_id=? AND status='active'`).get(streamId, pid);
    return r ? { streamId: String(r.stream_id), name: String(r.name) } : null;
  }

  activePmSeat(pid: string): { membershipId: string; sessionUid: string | null; botId: string } | null {
    const r = this.db.prepare(`SELECT membership_id, session_uid, bot_id FROM sf_project_memberships
      WHERE project_id=? AND role='pm' AND status='active' LIMIT 1`).get(pid);
    return r ? { membershipId: String(r.membership_id), sessionUid: strOrNull(r.session_uid), botId: String(r.bot_id) } : null;
  }

  /** Create the role seat of a newly bound N1 session. The session title snapshot goes to `title` — never a role word. */
  createSeat(pid: string, sessionUid: string, botId: string, role: N1RoleKey, streamId: string | null): string {
    const now = nowIso();
    const s = this.db.prepare(`SELECT title, session_id FROM sf_sessions WHERE session_uid=?`).get(sessionUid);
    const title = String(s?.title ?? '').trim() || String(s?.session_id ?? sessionUid);
    const id = `n1m_${randomUUID()}`;
    this.db.prepare(`INSERT INTO sf_project_memberships
      (membership_id,project_id,stream_id,bot_id,role,session_uid,preset_id,title,status,assigned_by,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,'active','owner',?,?)`)
      .run(id, pid, streamId, botId, role, sessionUid, role === 'worker' ? 'standard' : 'super-agent-pm', title, now, now);
    if (role === 'leader' && streamId) {
      this.db.prepare(`UPDATE sf_streams SET leader_bot_id=?, leader_session_uid=? WHERE stream_id=? AND project_id=?`)
        .run(botId, sessionUid, streamId, pid);
    }
    if (role === 'pm') {
      this.db.prepare(`UPDATE sf_projects SET default_bot_id=?, updated_at=? WHERE project_id=?`).run(botId, now, pid);
      this.db.prepare(`INSERT INTO sf_n1_project_settings (project_id,manager_session_uid,max_nudge_rounds)
        VALUES (?,?,2) ON CONFLICT(project_id) DO UPDATE SET manager_session_uid=excluded.manager_session_uid`).run(pid, sessionUid);
      this.db.prepare(`UPDATE sf_sessions SET project_id=?, stream_id=NULL, last_seen_at=? WHERE session_uid=?`).run(pid, now, sessionUid);
    } else if (streamId) {
      this.db.prepare(`UPDATE sf_sessions SET stream_id=?, last_seen_at=? WHERE session_uid=?`).run(streamId, now, sessionUid);
    }
    return id;
  }

  /** Deactivate one active seat (used only when a formal engine re-provision replaces it inside one N1 write tx). */
  deactivateSeat(pid: string, membershipId: string): void {
    const now = nowIso();
    const row = this.db.prepare(`SELECT membership_id, project_id, stream_id, bot_id, role, session_uid, status
      FROM sf_project_memberships WHERE membership_id=? AND project_id=?`).get(membershipId, pid);
    if (!row || String(row.status) !== 'active') return;
    const uid = strOrNull(row.session_uid);
    this.db.prepare(`UPDATE sf_project_memberships SET status='inactive', runtime_node_id=NULL, updated_at=?,
      binding_epoch=binding_epoch+1 WHERE membership_id=?`).run(now, membershipId);
    if (String(row.role) === 'leader' && row.stream_id != null) {
      this.db.prepare(`UPDATE sf_streams SET leader_bot_id=NULL, leader_session_uid=NULL
        WHERE stream_id=? AND project_id=? AND leader_bot_id=?`).run(String(row.stream_id), pid, String(row.bot_id));
    }
    if (String(row.role) === 'pm') {
      this.db.prepare(`UPDATE sf_projects SET default_bot_id=NULL, updated_at=? WHERE project_id=? AND default_bot_id=?`)
        .run(now, pid, String(row.bot_id));
      this.db.prepare(`UPDATE sf_n1_project_settings SET manager_session_uid=NULL WHERE project_id=? AND manager_session_uid=?`)
        .run(pid, uid);
    }
    if (uid) this.db.prepare(`UPDATE sf_sessions SET stream_id=NULL WHERE session_uid=?`).run(uid);
  }

  /**
   * Constrained in-place seat-role change (used for worker targets; PM/leader assignment goes through
   * engine.provisionProjectRole where a new seat is materially created). Keeps the same membership row
   * and all its identity columns; never writes `title`; maintains the formal mirror columns.
   */
  changeSeatRole(pid: string, membershipId: string, role: N1RoleKey, streamId: string | null): void {
    const now = nowIso();
    const row = this.db.prepare(`SELECT membership_id, session_uid, bot_id, role, stream_id, status
      FROM sf_project_memberships WHERE membership_id=? AND project_id=?`).get(membershipId, pid);
    if (!row || String(row.status) !== 'active') throw new Error('MEMBERSHIP_NOT_FOUND: 未找到可变更的岗位记录');
    const uid = strOrNull(row.session_uid);
    const oldRole = String(row.role);
    const oldStream = strOrNull(row.stream_id);
    const botId = String(row.bot_id);
    if (role === 'pm') {
      const pm = this.activePmSeat(pid);
      if (pm && pm.membershipId !== membershipId) {
        this.db.prepare(`UPDATE sf_project_memberships SET status='inactive', runtime_node_id=NULL, updated_at=?, binding_epoch=binding_epoch+1 WHERE membership_id=?`).run(now, pm.membershipId);
      }
    }
    if (role === 'leader' && streamId) {
      const other = this.db.prepare(`SELECT membership_id FROM sf_project_memberships WHERE project_id=? AND stream_id=? AND role='leader' AND status='active' AND membership_id<>? LIMIT 1`).get(pid, streamId, membershipId);
      if (other) this.db.prepare(`UPDATE sf_project_memberships SET status='inactive', runtime_node_id=NULL, updated_at=?, binding_epoch=binding_epoch+1 WHERE membership_id=?`).run(now, String(other.membership_id));
    }
    this.db.prepare(`UPDATE sf_project_memberships SET role=?, stream_id=?, preset_id=?, updated_at=?,
      binding_epoch=binding_epoch+1 WHERE membership_id=?`)
      .run(role, role === 'pm' ? null : streamId, role === 'worker' ? 'standard' : 'super-agent-pm', now, membershipId);
    if (oldRole === 'leader' && oldStream && !(role === 'leader' && streamId === oldStream)) {
      this.db.prepare(`UPDATE sf_streams SET leader_bot_id=NULL, leader_session_uid=NULL
        WHERE stream_id=? AND project_id=? AND leader_bot_id=?`).run(oldStream, pid, botId);
    }
    if (oldRole === 'pm' && role !== 'pm') {
      this.db.prepare(`UPDATE sf_projects SET default_bot_id=NULL, updated_at=? WHERE project_id=? AND default_bot_id=?`).run(now, pid, botId);
      this.db.prepare(`UPDATE sf_n1_project_settings SET manager_session_uid=NULL WHERE project_id=? AND manager_session_uid=?`).run(pid, uid);
    }
    if (role === 'leader' && streamId) {
      this.db.prepare(`UPDATE sf_streams SET leader_bot_id=?, leader_session_uid=? WHERE stream_id=? AND project_id=?`)
        .run(botId, uid, streamId, pid);
      this.db.prepare(`UPDATE sf_sessions SET project_id=?, stream_id=? WHERE session_uid=?`).run(pid, streamId, uid);
    } else if (role === 'pm') {
      this.db.prepare(`UPDATE sf_projects SET default_bot_id=?, updated_at=? WHERE project_id=?`).run(botId, now, pid);
      this.db.prepare(`UPDATE sf_n1_project_settings SET manager_session_uid=? WHERE project_id=?`).run(uid, pid);
      this.db.prepare(`UPDATE sf_sessions SET project_id=?, stream_id=NULL WHERE session_uid=?`).run(pid, uid);
    } else {
      this.db.prepare(`UPDATE sf_sessions SET project_id=?, stream_id=? WHERE session_uid=?`).run(pid, streamId, uid);
    }
  }

  /**
   * Keep the seat and the session on the same BOT before `engine.switchSessionBot` (same N1 write
   * transaction). Touches only the identity column: role / stream_id / title / status stay intact.
   * If the following engine call fails, the outer store transaction rolls this update back together.
   */
  syncSeatBot(pid: string, membershipId: string, botId: string): void {
    const now = nowIso();
    const row = this.db.prepare(`SELECT membership_id, role, stream_id, session_uid FROM sf_project_memberships
      WHERE membership_id=? AND project_id=? AND status='active'`).get(membershipId, pid);
    if (!row) throw new Error('MEMBERSHIP_NOT_FOUND: 未找到可同步伙伴的岗位记录');
    const result = this.db.prepare(`UPDATE sf_project_memberships SET bot_id=?, updated_at=?,
      binding_epoch=binding_epoch+1 WHERE membership_id=? AND project_id=? AND status='active'`)
      .run(botId, now, membershipId, pid);
    if (Number(result.changes) === 0) throw new Error('MEMBERSHIP_NOT_FOUND: 未找到可同步伙伴的岗位记录');
    if (String(row.role) === 'leader' && row.stream_id != null) {
      this.db.prepare(`UPDATE sf_streams SET leader_bot_id=?, leader_session_uid=? WHERE stream_id=? AND project_id=?`)
        .run(botId, strOrNull(row.session_uid), String(row.stream_id), pid);
    }
    if (String(row.role) === 'pm') {
      this.db.prepare(`UPDATE sf_projects SET default_bot_id=?, updated_at=? WHERE project_id=?`).run(botId, now, pid);
    }
  }

  /** Exact pre-change `sf_sessions.title` used to restore a real (even byte-over-80) title after provisioning. */
  rawSessionTitle(sessionUid: string): string | null {
    const r = this.db.prepare('SELECT title FROM sf_sessions WHERE session_uid=?').get(sessionUid);
    return r ? strOrNull(r.title) : null;
  }

  /** Put the user's original title back on both tables after provisionProjectRole's normalized temp title. */
  restoreSeatTitle(sessionUid: string, membershipId: string, title: string): void {
    this.db.prepare('UPDATE sf_sessions SET title=? WHERE session_uid=?').run(title, sessionUid);
    this.db.prepare('UPDATE sf_project_memberships SET title=? WHERE membership_id=?').run(title, membershipId);
  }

  /** Worker in-place role change audit trail: project.role_assigned event + four-slot sf_audit row. */
  recordRoleAssignedEvent(input: {
    projectId: string; sessionUid: string; membershipId: string; botId: string;
    role: N1RoleKey; streamId: string | null; previousRole: string; previousStreamId: string | null;
    actorKind: string; actorId: string; onBehalfOf: string | null; recordedBy: string; delegationRef: string | null;
  }): void {
    const traceId = nextId('trace');
    const event = appendChainedEventRow(this.db, {
      type: 'project.role_assigned',
      actor: { kind: input.actorKind, id: input.actorId },
      subject: { kind: 'project_membership', id: input.membershipId },
      payload: {
        projectId: input.projectId, sessionUid: input.sessionUid, botId: input.botId, role: input.role,
        streamId: input.streamId, previousRole: input.previousRole, previousStreamId: input.previousStreamId,
      },
      refs: [
        { kind: 'project', id: input.projectId }, { kind: 'bot', id: input.botId },
        ...(input.streamId ? [{ kind: 'stream', id: input.streamId }] : []),
        { kind: 'session', id: input.sessionUid },
      ],
      traceId,
    }, { redact: true, indexOriginalRefs: true });
    insertAuditRow(this.db, {
      actorKind: input.actorKind, actorId: input.actorId, action: 'project.role.assign',
      targetKind: 'project_membership', targetId: input.membershipId, decision: 'allow',
      reason: `role=${input.role},previousRole=${input.previousRole},streamId=${input.streamId ?? ''}`,
      traceId, eventId: event.eventId, onBehalfOf: input.onBehalfOf,
      recordedBy: input.recordedBy, delegationRef: input.delegationRef,
    });
  }

  unbind(pid: string, uid: string): void {
    this.db.prepare(`UPDATE sf_project_memberships SET status='inactive',updated_at=?,binding_epoch=binding_epoch+1
      WHERE project_id=? AND session_uid=? AND status='active'`).run(nowIso(), pid, uid);
    this.db.prepare('DELETE FROM sf_n1_session_exec_config WHERE project_id=? AND session_uid=?').run(pid, uid);
    this.db.prepare(`UPDATE sf_n1_project_settings SET manager_session_uid=NULL WHERE project_id=? AND manager_session_uid=?`).run(pid, uid);
    this.db.prepare(`UPDATE sf_outcome_requests SET team_session_uids_json=(SELECT json_group_array(value)
      FROM json_each(team_session_uids_json) WHERE value<>?),updated_at=? WHERE project_id=?
      AND EXISTS(SELECT 1 FROM json_each(team_session_uids_json) WHERE value=?)`).run(uid, nowIso(), pid, uid);
  }

  settings(pid: string): N1ProjectSettings {
    const r = this.db.prepare('SELECT * FROM sf_n1_project_settings WHERE project_id=?').get(pid);
    return { managerSessionUid: strOrNull(r?.manager_session_uid), maxNudgeRounds: Number(r?.max_nudge_rounds ?? 2) };
  }

  saveSettings(pid: string, settings: N1ProjectSettings): void {
    this.db.prepare(`INSERT INTO sf_n1_project_settings (project_id,manager_session_uid,max_nudge_rounds) VALUES (?,?,?)
      ON CONFLICT(project_id) DO UPDATE SET manager_session_uid=excluded.manager_session_uid,max_nudge_rounds=excluded.max_nudge_rounds`)
      .run(pid, settings.managerSessionUid, settings.maxNudgeRounds);
  }

  insert(pid: string, input: N1OutcomeCreateInput): string {
    const id = `out_${randomUUID()}`;
    const now = nowIso();
    // Creating a saved requirement is not proof that any session started running. It always
    // begins pending; only a confirmed receipt or a trusted bridge claim may move it to running.
    this.db.prepare(`INSERT INTO sf_outcome_requests (outcome_id,project_id,name,spec,original_spec,status,team_session_uids_json,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(id, pid, input.name, input.spec, input.spec, 'pending',
        JSON.stringify(input.teamSessionUids), now, now);
    return id;
  }

  updateRequirement(id: string, input: N1OutcomeCreateInput): void {
    this.db.prepare(`UPDATE sf_outcome_requests SET name=?,spec=?,team_session_uids_json=?,updated_at=? WHERE outcome_id=?`)
      .run(input.name, input.spec, JSON.stringify(input.teamSessionUids), nowIso(), id);
  }

  state(id: string, status: N1OutcomeItem['status'], nudgeCount: number, reason: string | null = null,
    progress: string | null = null, accepted: string | null = null): void {
    this.db.prepare(`UPDATE sf_outcome_requests SET status=?,nudge_count=?,block_reason=?,progress_note=?,
      accepted_version_id=?,updated_at=? WHERE outcome_id=?`).run(status, nudgeCount, reason, progress, accepted, nowIso(), id);
  }

  /** A confirmed start may only promote a still-pending requirement; never resurrect review/done/blocked. */
  confirmRunning(id: string): void {
    this.db.prepare(`UPDATE sf_outcome_requests SET status='running',updated_at=? WHERE outcome_id=? AND status='pending'`)
      .run(nowIso(), id);
  }

  addEvent(id: string, e: N1EventInput): string {
    const eventId = `oe_${randomUUID()}`;
    const now = nowIso();
    this.db.prepare(`INSERT INTO sf_outcome_events (event_id,outcome_id,kind,text,timecode_sec,is_revision,target_uids_json,
      target_labels_json,delivery_id,created_at,source_session_uid,source_seq,dispatch_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(eventId, id, e.kind, e.text, e.timecodeSec ?? null, e.isRevision === undefined ? null : Number(e.isRevision),
        JSON.stringify((e.targets ?? []).map(t => t.sessionUid)), JSON.stringify((e.targets ?? []).map(t => t.name)),
        e.deliveryId ?? null, now, e.source?.uid ?? null, e.source?.seq ?? null, e.dispatch ? JSON.stringify(e.dispatch) : null);
    this.db.prepare('UPDATE sf_outcome_requests SET updated_at=? WHERE outcome_id=?').run(now, id);
    return eventId;
  }

  recordReceipt(eventId: string, targets: N1DispatchTarget[], summary: string): void {
    this.db.prepare(`UPDATE sf_outcome_events SET dispatch_json=?,text=text||char(10)||? WHERE event_id=?`)
      .run(JSON.stringify(targets), summary, eventId);
  }

  /**
   * Only the latest commission round addressed to this session counts. The latest
   * requirement/ask is chosen per session (by target_uids_json), never by the
   * outcome-wide last event: a failed seat being re-dispatched must not close the
   * still-running round of a peer that was not addressed. A review state does not
   * close the round: another invited seat may still deliver a parallel option. Once
   * this session's round is done, or a newer requirement/ask addresses it, the old
   * round is closed. A newer event that addressed the session still supersedes the
   * old round even when its own dispatch failed (no fallback to a stale event).
   */
  pendingTurns(hostId: string, seq: number, requestIds?: readonly string[]) {
    const rows = this.db.prepare(`SELECT r.outcome_id,r.project_id,s.session_uid,e.event_id,e.rowid AS start FROM sf_sessions s
      JOIN sf_projects p ON p.project_id=s.project_id AND p.status='active'
      JOIN sf_outcome_requests r ON r.project_id=p.project_id AND r.status IN ('running','pending','review')
      JOIN sf_outcome_events e ON e.rowid=(SELECT MAX(x.rowid) FROM sf_outcome_events x WHERE x.outcome_id=r.outcome_id
        AND x.kind IN ('requirement','ask')
        AND EXISTS(SELECT 1 FROM json_each(x.target_uids_json) xt WHERE xt.value=s.session_uid))
      WHERE ${active} AND s.session_id=? AND NOT EXISTS(SELECT 1 FROM sf_outcome_events seen
        WHERE seen.outcome_id=r.outcome_id AND seen.source_session_uid=s.session_uid
          AND (seen.source_seq>=? OR (seen.rowid>e.rowid AND seen.kind='delivery')))
      AND EXISTS(SELECT 1 FROM json_each(e.dispatch_json) j WHERE json_extract(j.value,'$.uid')=s.session_uid
        AND json_extract(j.value,'$.status') IS NOT 'failed')`).all(hostId, seq);
    return rows.filter(r => {
      if (!requestIds) return true;
      return !!this.db.prepare(`SELECT 1 FROM sf_outcome_events a,json_each(a.dispatch_json) j WHERE a.outcome_id=?
        AND a.rowid>=? AND (a.rowid=? OR a.kind='nudge') AND json_extract(j.value,'$.uid')=?
        AND json_extract(j.value,'$.status') IS NOT 'failed' AND json_extract(j.value,'$.requestId') IN (SELECT value FROM json_each(?))`)
        .get(r.outcome_id, r.start, r.start, r.session_uid, JSON.stringify(requestIds));
    }).map(r => ({ id: String(r.outcome_id), pid: String(r.project_id), uid: String(r.session_uid), eventId: String(r.event_id) }));
  }

  addVersion(id: string, v: N1OutcomeVersion, sourceKind: string, sourceSeq?: number): void {
    this.db.prepare(`INSERT INTO sf_outcome_deliveries (delivery_id,outcome_id,group_id,version_label,kind,title,uri,summary,
      by_session_uid,by_host_session_id,by_bot_name,source_kind,source_seq,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(v.id, id, v.groupId, v.versionLabel, v.kind, v.title, v.uri, v.summary, v.bySessionUid, v.byHostSessionId,
        v.byBotName, sourceKind, sourceSeq ?? null, v.createdAt);
  }

  groupVersions(id: string, versions: N1OutcomeVersion[]): void {
    const update = this.db.prepare('UPDATE sf_outcome_deliveries SET group_id=?,version_label=? WHERE outcome_id=? AND delivery_id=?');
    for (const v of versions) update.run(v.groupId, v.versionLabel, id, v.id);
  }

  /** Three bounded queries, not a history lookup per card. rowid breaks millisecond ties. */
  outcomes(filter: { pid: string } | { id: string }): N1OutcomeItem[] {
    const [column, value] = 'pid' in filter ? ['project_id', filter.pid] : ['outcome_id', filter.id];
    const rows = this.db.prepare(`SELECT r.*,coalesce(s.max_nudge_rounds,2) AS rounds FROM sf_outcome_requests r
      LEFT JOIN sf_n1_project_settings s ON s.project_id=r.project_id WHERE r.${column}=? ORDER BY r.updated_at DESC,r.rowid DESC`).all(value);
    const items = new Map<string, N1OutcomeItem>();
    for (const r of rows) items.set(String(r.outcome_id), {
      id: String(r.outcome_id), projectId: String(r.project_id), name: String(r.name), spec: String(r.spec),
      status: r.status as N1OutcomeItem['status'], teamSessionUids: JSON.parse(String(r.team_session_uids_json)),
      versions: [], events: [], deliveryCount: 0, nudgeCount: Number(r.nudge_count), maxNudgeRounds: Number(r.rounds),
      blockReason: strOrNull(r.block_reason), progressNote: strOrNull(r.progress_note), updatedAt: String(r.updated_at),
    });
    if (!items.size) return [];
    const history = ` WHERE outcome_id IN (SELECT outcome_id FROM sf_outcome_requests WHERE ${column}=?) ORDER BY created_at,rowid`;
    for (const { outcome_id, ...v } of this.db.prepare(versionSelect + history).all(value)) {
      const item = items.get(String(outcome_id))!;
      item.versions.push(v as unknown as N1OutcomeVersion);
      item.deliveryCount++;
    }
    for (const r of this.db.prepare('SELECT * FROM sf_outcome_events' + history).all(value)) {
      items.get(String(r.outcome_id))!.events.push(mapEvent(r));
    }
    return [...items.values()];
  }
}

function mapEvent(r: Row): N1FollowEvent {
  return { id: String(r.event_id), outcomeId: String(r.outcome_id), kind: r.kind as N1FollowEvent['kind'],
    text: String(r.text), timecodeSec: r.timecode_sec === null ? null : Number(r.timecode_sec),
    isRevision: r.is_revision === null ? null : r.is_revision === 1, targetSessionUids: JSON.parse(String(r.target_uids_json)),
    targetLabels: JSON.parse(String(r.target_labels_json)), deliveryId: strOrNull(r.delivery_id), createdAt: String(r.created_at) };
}
