import { randomUUID } from "node:crypto";
import { nextId, nowIso } from "../domain/ids.ts";
import { readCorpusTextSafe } from "../domain/redact.ts";
import type {
  N1BotOption, N1CandidateSession, N1FollowEvent, N1OutcomeCreateInput, N1OutcomeItem,
  N1OutcomeVersion, N1ProjectResourceItem, N1ProjectSettings, N1ProjectSummary,
  N1PushPerSession, N1SessionBinding,
} from "../shared/stage-n1-contracts.ts";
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
    this.db.prepare(`INSERT INTO sf_audit (audit_id,ts,actor_kind,actor_id,action,target_kind,target_id,
      decision,reason,trace_id,on_behalf_of,recorded_by,delegation_ref) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(nextId('audit'), nowIso(), automatic ? 'system' : denied ? 'panel' : 'human',
        automatic ? 'n1-turn' : denied ? 'viewer' : 'owner', `n1.${action}`, action.startsWith('outcome.') ? 'outcome' : 'project',
        id, denied ? 'deny' : 'allow', denied ? 'OWNER_REQUIRED' : automatic ? 'turn_end' : 'owner_action',
        nextId('trace'), denied ? null : 'human:owner', automatic ? 'session/event' : 'panel:http',
        automatic ? `outcome:${id}` : denied ? null : 'human_gate:owner_panel');
  }

  projects(id?: string): N1ProjectSummary[] {
    const rows = this.db.prepare(`SELECT p.project_id,p.name,p.status,p.updated_at,
      (SELECT COUNT(DISTINCT s.session_uid) FROM sf_sessions s LEFT JOIN sf_project_memberships m
        ON m.session_uid=s.session_uid AND m.project_id=p.project_id AND m.status='active'
        WHERE s.host='dsh' AND (s.project_id=p.project_id OR m.membership_id IS NOT NULL)) AS sessions,
      COUNT(*) FILTER(WHERE r.status='pending') AS pending, COUNT(*) FILTER(WHERE r.status='running') AS running,
      COUNT(*) FILTER(WHERE r.status='review') AS review, COUNT(*) FILTER(WHERE r.status='blocked') AS blocked,
      COUNT(*) FILTER(WHERE r.status='done') AS done
      FROM sf_projects p LEFT JOIN sf_outcome_requests r ON r.project_id=p.project_id
      WHERE (? IS NULL OR p.project_id=?) GROUP BY p.project_id ORDER BY p.updated_at DESC,p.project_id`)
      .all(id ?? null, id ?? null);
    return rows.map(r => ({ id: String(r.project_id), name: String(r.name), archived: r.status === 'archived',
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

  /** Artifact bookmarks are projected by ProjectOutcomesService. Never select sealed or credential metadata. */
  resources(id: string): N1ProjectResourceItem[] {
    return this.db.prepare(`SELECT i.id,i.kind,json_extract(i.metadata,'$.title') AS title,
        json_extract(i.metadata,'$.location') AS location,json_extract(i.metadata,'$.note') AS note
      FROM sf_library_items i JOIN sf_library_projects p ON p.item_id=i.id
      WHERE p.project_id=? AND i.kind IN ('machine','workspace','dependency','document','service','note')
        AND coalesce(json_extract(i.metadata,'$.kind'), i.kind)=i.kind ORDER BY i.id`).all(id)
      .map(r => ({ id: String(r.id), kind: String(r.kind), title: readCorpusTextSafe(String(r.title ?? r.id)),
        location: readCorpusTextSafe(String(r.location ?? '')), note: readCorpusTextSafe(String(r.note ?? '')) }));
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

  bindings(pid: string): N1SessionBinding[] {
    return this.db.prepare(`SELECT s.session_id,s.session_uid,s.title AS name,s.status,s.host_archived,
        coalesce(m.bot_id,s.bot_id) AS bot_id,b.name AS bot_name,m.role,m.title,m.membership_id,
        c.role_title,c.location_group,c.device_id,c.executor_kind,c.executor_model,c.share_rule
      FROM sf_sessions s ${membership} LEFT JOIN sf_bots b ON b.bot_id=coalesce(m.bot_id,s.bot_id)
      LEFT JOIN sf_n1_session_exec_config c ON c.project_id=? AND c.session_uid=s.session_uid
      WHERE s.host='dsh' AND ${bound} ORDER BY s.opened_at,s.session_uid`).all(pid, pid, pid).map(r => ({
        sessionUid: String(r.session_uid), hostSessionId: strOrNull(r.session_id), name: String(r.name || r.session_id),
        status: r.host_archived === 1 ? 'archived' : String(r.status), botId: strOrNull(r.bot_id), botName: strOrNull(r.bot_name),
        membershipId: strOrNull(r.membership_id), roleKey: r.role === 'pm' ? 'pm' : 'worker',
        roleTitle: String(r.role_title || r.title || (r.role === 'pm' ? '项目经理' : '执行成员')),
        locationGroup: (r.location_group ?? 'default') as N1SessionBinding['locationGroup'], deviceId: strOrNull(r.device_id),
        executorKind: (r.executor_kind ?? 'dsh') as N1SessionBinding['executorKind'], executorModel: String(r.executor_model || '默认模型'),
        shareRule: (r.share_rule ?? 'confirm_each') as N1SessionBinding['shareRule'],
      }));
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

  saveBinding(pid: string, binding: Pick<N1SessionBinding, 'sessionUid' | 'botId' | 'roleTitle' | 'roleKey' | 'locationGroup' |
    'deviceId' | 'executorKind' | 'executorModel' | 'shareRule' | 'membershipId'>): void {
    const b = binding;
    const now = nowIso();
    if (b.membershipId) {
      this.db.prepare(`UPDATE sf_project_memberships SET role=?,stream_id=NULL,title=?,bot_id=?,updated_at=?,
        binding_epoch=binding_epoch+1 WHERE project_id=? AND membership_id=? AND session_uid=? AND status='active'`)
        .run(b.roleKey, b.roleTitle, b.botId, now, pid, b.membershipId, b.sessionUid);
    } else {
      this.db.prepare(`INSERT INTO sf_project_memberships (membership_id,project_id,stream_id,bot_id,role,session_uid,title,created_at,updated_at)
        VALUES (?,?,NULL,?,?,?,?,?,?)`).run(`n1m_${randomUUID()}`, pid, b.botId, b.roleKey, b.sessionUid, b.roleTitle, now, now);
    }
    this.db.prepare(`INSERT INTO sf_n1_session_exec_config
      (project_id,session_uid,role_title,location_group,device_id,executor_kind,executor_model,share_rule)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(project_id,session_uid) DO UPDATE SET role_title=excluded.role_title,
      location_group=excluded.location_group,device_id=excluded.device_id,executor_kind=excluded.executor_kind,
      executor_model=excluded.executor_model,share_rule=excluded.share_rule`)
      .run(pid, b.sessionUid, b.roleTitle, b.locationGroup, b.deviceId, b.executorKind, b.executorModel, b.shareRule);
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
    this.db.prepare(`INSERT INTO sf_outcome_requests (outcome_id,project_id,name,spec,original_spec,status,team_session_uids_json,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(id, pid, input.name, input.spec, input.spec, input.teamSessionUids.length ? 'running' : 'pending',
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
   * Only the latest commission round counts. A review state does not close the
   * round: another invited seat may still deliver a parallel option. Once the
   * outcome is done, or a newer requirement/ask exists, the old round is closed.
   */
  pendingTurns(hostId: string, seq: number, requestIds?: readonly string[]) {
    const rows = this.db.prepare(`SELECT r.outcome_id,r.project_id,s.session_uid,e.event_id,e.rowid AS start FROM sf_sessions s
      JOIN sf_projects p ON p.project_id=s.project_id AND p.status='active'
      JOIN sf_outcome_requests r ON r.project_id=p.project_id AND r.status IN ('running','pending','review')
      JOIN sf_outcome_events e ON e.rowid=(SELECT MAX(x.rowid) FROM sf_outcome_events x WHERE x.outcome_id=r.outcome_id
        AND x.kind IN ('requirement','ask'))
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
