import type { SuperfishEngine } from "../../domain/engine.ts";
import type { OnboardingDraft, OnboardingSessionSummary } from "../../domain/onboarding/types.ts";
import { sha256Hex } from "../../domain/hashing.ts";
import { inImmediateTx, type SqlDatabase } from "../../storage/sqlite-engine.ts";
import type { OwnerAttribution4 } from "./drafts-service.ts";
import { OnboardingError } from "./scan-service.ts";
import { safeSessionId } from "./scan-privacy.ts";

type Engine = Pick<SuperfishEngine, "createProject" | "createStream" | "getProjectDetail" |
  "getSessionByHostId" | "upsertSession" | "claimSessionToProject" | "deleteProject">;
export interface OnboardingPendingFollowUp {
  readonly field: "goalText" | "recommendedBots";
  readonly label: string;
  readonly reason: string;
  readonly status: "pending_owner_confirmation";
}
export type ProjectReceipt = { projectId?: string; projectKey: string; title: string; streamCount: number; sessionCount: number;
  pendingActions?: ("goal_review" | "member_appointment")[];
  pendingFollowUps?: OnboardingPendingFollowUp[] };
export interface OnboardingProjectPort {
  /** Same control connection as the drafts service; nested engine writes use savepoints. */
  create(key: string, draft: OnboardingDraft, attr: OwnerAttribution4): ProjectReceipt;
  fingerprint(key: string): string | null;
  remove(key: string, attr: OwnerAttribution4, verified: boolean): void;
}
const fingerprint = (v: unknown) => sha256Hex(JSON.stringify(v));
function requireOk<T>(res: { ok: true; data: T } | { ok: false; code: string }): T {
  if (!res.ok) throw new OnboardingError(res.code, "正式项目操作未完成，本批改动已取消。", 409);
  return res.data;
}
function attributed(a: OwnerAttribution4) {
  return { actorKind: "human" as const, actorId: a.actor, attribution: { actorKind: "human" as const,
    actorId: a.actor, onBehalfOf: a.onBehalfOf, recordedBy: a.recordedBy, delegationRef: a.delegationRef } };
}
export function createOnboardingProjectPort(engine: Engine): OnboardingProjectPort {
  return {
    create(projectKey, d, attr) {
      const actor = attributed(attr);
      const p = requireOk(engine.createProject({ key: projectKey, name: d.name, type: "mixed" }, attr.actor, actor));
      const streams = d.worklines.map(w => requireOk(engine.createStream({ projectKey, name: w.name, ...actor })));
      const sessions = d.sessions.filter(s => s.selected !== false);
      for (const s of sessions) {
        const session = requireOk(engine.getSessionByHostId("dsh", s.sessionId)) ?? requireOk(engine.upsertSession({
          host: "dsh", sessionId: s.sessionId, status: "idle", title: s.title, skipAutoMatch: true,
        }));
        if (session.projectId || session.parentSessionUid || session.streamId) {
          throw new OnboardingError("SESSION_ALREADY_ASSIGNED", "有会话已归属其他项目或不是主会话，请重新选择。", 409);
        }
        requireOk(engine.claimSessionToProject(session.sessionUid, p.projectId,
          streams.length === 1 ? streams[0]!.streamId : null, attr.actor, actor));
      }
      const pendingActions: NonNullable<ProjectReceipt["pendingActions"]> = [];
      const pendingFollowUps: OnboardingPendingFollowUp[] = [];
      if (d.goalText.trim()) {
        pendingActions.push("goal_review");
        pendingFollowUps.push({ field: "goalText", label: "一句话目标",
          reason: "目标文本已保留在草案，需本人确认后单独设置正式目标，未自动写入。", status: "pending_owner_confirmation" });
      }
      if (d.recommendedBots.some(b => b.selected)) {
        pendingActions.push("member_appointment");
        pendingFollowUps.push({ field: "recommendedBots", label: "推荐成员",
          reason: "推荐成员已保留在草案，需本人确认后按正式岗位流程逐一任命，未自动写入。", status: "pending_owner_confirmation" });
      }
      return { projectId: p.projectId, projectKey, title: p.name, streamCount: streams.length, sessionCount: sessions.length,
        pendingActions, pendingFollowUps };
    },
    fingerprint(key) {
      const detail = engine.getProjectDetail(key);
      if (!detail.ok) return null;
      // Keep later human edits, new links, new members and new output. Activity timestamps are not edits.
      const { presence: _presence, scopeOverlaps: _overlaps, sessions, ...project } = detail.data;
      return fingerprint({ project, sessions: sessions.map(s => [s.sessionUid, s.botId, s.streamId, s.title])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))) });
    },
    remove(key, attr, verified) {
      if (!verified) throw new OnboardingError("OWNER_CONFIRM_REQUIRED", "撤回正式项目需要本人再次确认。", 403);
      requireOk(engine.deleteProject(key, { ...attributed(attr), confirmed: true, humanApprovalVerified: verified }));
    },
  };
}

export function createRealDrafts(sessions: OnboardingSessionSummary[], runId: string): OnboardingDraft[] {
  const groups = new Map<string, OnboardingSessionSummary[]>();
  const seen = new Set<string>();
  for (const session of sessions) {
    if (!session.sessionId || seen.has(session.sessionId)) continue;
    seen.add(session.sessionId);
    const folder = session.folder.trim() || session.title;
    const group = groups.get(folder) ?? [];
    group.push(session);
    groups.set(folder, group);
  }
  return Array.from(groups, ([folder, members]) => {
    const draftId = `draft_${fingerprint([runId, folder]).slice(0, 24)}`;
    return { draftId, name: folder.split(/[\\/]/).filter(Boolean).at(-1) || members[0]!.title,
      goalText: "", selected: true, recommendedBots: [], worklines: [{ id: `${draftId}_main`, name: "主要工作" }],
      sessions: members.map(({ title, sessionId }) => ({ title, sessionId, selected: true })) };
  });
}
function portOrFail(port?: OnboardingProjectPort) {
  if (!port) throw new OnboardingError("PROJECT_PORT_MISSING", "正式项目服务未连接，未创建或撤回项目。", 503);
  return port;
}
function audit(db: SqlDatabase, ts: string, action: string, batchId: string, a: OwnerAttribution4, detail: unknown) {
  db.prepare(`INSERT INTO sf_ob3_audit_log (audit_id,ts,action,target_id,actor,on_behalf_of,recorded_by,delegation_ref,detail_json)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(`oba_${crypto.randomUUID()}`, ts, action, batchId, a.actor, a.onBehalfOf, a.recordedBy,
      a.delegationRef, JSON.stringify(detail));
}
export function commitRealDrafts(db: SqlDatabase, port: OnboardingProjectPort | undefined, runId: string,
  chosen: OnboardingDraft[], stale: string[], attr: OwnerAttribution4, ts: string) {
  const service = portOrFail(port);
  const digest = fingerprint(chosen.slice().sort((a, b) => a.draftId.localeCompare(b.draftId)));
  const batchId = `real_${fingerprint([runId, digest])}`;
  return inImmediateTx(db, () => {
    const scan = db.prepare("SELECT * FROM sf_ob3_scan_runs WHERE run_id=?").get(runId);
    if (!scan || scan.state !== "done") throw new OnboardingError("SCAN_NOT_READY", "请等待扫描完成。", 409);
    const valid = new Set((JSON.parse(String(scan.sessions_json)) as OnboardingSessionSummary[]).map(s => s.sessionId).filter(safeSessionId));
    const existing = db.prepare("SELECT batch_id,status FROM sf_ob3_commit_batches WHERE run_id=? LIMIT 1").get(runId);
    let createdProjects: ProjectReceipt[] = [];
    if (existing) {
      if (existing.batch_id !== batchId || existing.status !== "active") {
        throw new OnboardingError("BATCH_ALREADY_CONFIRMED", "本批已处理，请重新扫描后再确认。", 409);
      }
      createdProjects = db.prepare("SELECT snapshot_json FROM sf_ob3_commit_items WHERE batch_id=? ORDER BY rowid").all(batchId)
        .map(row => JSON.parse(String(row.snapshot_json)) as ProjectReceipt);
    } else {
      db.prepare(`INSERT INTO sf_ob3_commit_batches (batch_id,run_id,status,created_at,actor,on_behalf_of,recorded_by,delegation_ref)
        VALUES (?,?,'active',?,?,?,?,?)`).run(batchId, runId, ts, attr.actor, attr.onBehalfOf, attr.recordedBy, attr.delegationRef);
      for (const d of chosen) {
        for (const s of d.sessions) if (s.selected !== false && !valid.delete(s.sessionId)) {
          throw new OnboardingError("SESSION_SCOPE_CHANGED", "本批未包含该会话或会话重复，请重新选择。", 409);
        }
        const key = `ob-${fingerprint([batchId, d.draftId]).slice(0, 32)}`;
        const receipt = service.create(key, d, attr);
        const hash = service.fingerprint(key);
        if (!hash) throw new OnboardingError("PROJECT_READBACK_FAILED", "新项目未能核对，已取消本批。", 409);
        db.prepare(`INSERT INTO sf_ob3_commit_items (item_id,batch_id,project_key,label,snapshot_json,snapshot_hash,status,created_at)
          VALUES (?,?,?,?,?,?,'active',?)`).run(key, batchId, key, d.name, JSON.stringify(receipt), hash, ts);
        createdProjects.push(receipt);
      }
      audit(db, ts, "onboarding_commit", batchId, attr, { createdProjects, skippedStaleIds: stale });
    }
    return { batchId, createdProjects, proposedByKind: "bot", skippedStaleIds: stale,
      message: `已创建 ${createdProjects.length} 个项目` + (stale.length ? `，另有 ${stale.length} 项已失效，已跳过。` : "。") +
        (createdProjects.some(p => p.pendingActions?.length) ? "草案中的目标和推荐成员尚未应用，请分别确认目标和任命成员。" : ""),
      ...(createdProjects.some(p => p.pendingFollowUps?.length)
        ? { pendingFollowUps: createdProjects.flatMap(p => p.pendingFollowUps ?? []) } : {}) };
  });
}

// Project creation writes no library items. Every ordinary link is therefore external to
// the batch, even with identical timestamps. Never read the sealed credential envelope.
function removalGuard(db: SqlDatabase, key: string, receipt: ProjectReceipt) {
  const reasons: string[] = [];
  let credentials = 0;
  try {
    const rows = db.prepare("SELECT project_id, key FROM sf_projects WHERE key=? OR project_id=?").all(key, key);
    const id = receipt.projectId;
    if (!id || rows.length !== 1 || rows[0]?.project_id !== id || rows[0].key !== key) {
      reasons.push("无法核对创建时的项目编号");
      return { reasons, credentials };
    }
    const links = db.prepare(`SELECT p.item_id,i.kind,i.version,i.metadata,
      (SELECT count(*) FROM sf_library_versions v WHERE v.item_id=p.item_id) versions,
      (SELECT count(*) FROM sf_library_events e WHERE e.item_id=p.item_id) events
      FROM sf_library_projects p LEFT JOIN sf_library_items i ON i.id=p.item_id WHERE p.project_id=?`).all(id);
    for (const link of links) {
      const item = JSON.parse(String(link.metadata));
      if (link.kind === "credential" && item?.kind === link.kind && item.id === link.item_id &&
          item.version === link.version && Array.isArray(item.links) && item.links.every((x: unknown) => !!x) &&
          item.links.some((x: { projectId: string }) => x.projectId === id)) credentials++;
      else reasons.push(`发现批次外或无法核实的项目资料（${link.versions} 版，${link.events} 条记录）`);
    }
    if (db.prepare(`SELECT 1 FROM sf_station_tasks WHERE project_id=? OR room_id IN
        (SELECT room_id FROM sf_rooms WHERE project_id=?) OR membership_id IN
        (SELECT membership_id FROM sf_project_memberships WHERE project_id=?) LIMIT 1`).get(id, id, id)) reasons.push("已有驻点任务");
    for (const [table, label] of [["sf_docs", "文档"], ["sf_goal_proposals", "目标提案"], ["sf_project_roots", "项目目录"],
      ["sf_kr_deliveries", "成果交付"], ["sf_kr_proposals", "成果提案"], ["sf_project_key_results", "关键成果"],
      ["sf_project_memberships", "项目成员"], ["sf_question_tickets", "提问"], ["sf_approvals", "审批"], ["sf_attention", "提醒"]]) {
      if (db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? LIMIT 1`).get(id)) reasons.push(`已有${label}`);
    }
  } catch { reasons.push("无法核对项目关联资料及版本"); }
  return { reasons, credentials };
}
export function rollbackRealDrafts(db: SqlDatabase, port: OnboardingProjectPort | undefined, batchId: string,
  attr: OwnerAttribution4, verified: boolean, ts: string) {
  const service = portOrFail(port);
  if (!verified) throw new OnboardingError("OWNER_CONFIRM_REQUIRED", "撤回正式项目需要本人再次确认。", 403);
  return inImmediateTx(db, () => {
    const skippedEditedItems: { label: string; reason: string }[] = [];
    let removedCount = 0, removedSessionCount = 0, removedWorklineCount = 0, detachedCredentialCount = 0;
    for (const item of db.prepare("SELECT * FROM sf_ob3_commit_items WHERE batch_id=? AND status='active'").all(batchId)) {
      const key = String(item.project_key);
      const receipt = JSON.parse(String(item.snapshot_json)) as ProjectReceipt;
      const { reasons, credentials } = removalGuard(db, key, receipt);
      if (service.fingerprint(key) !== item.snapshot_hash) reasons.push("项目、工作线或会话已改变或无法核实");
      const same = !reasons.length;
      if (same) {
        service.remove(key, attr, verified);
        detachedCredentialCount += credentials;
        removedCount++; removedSessionCount += receipt.sessionCount; removedWorklineCount += receipt.streamCount;
      } else skippedEditedItems.push({ label: String(item.label), reason: `${reasons.join("，")}。已保留项目、会话和资料。` });
      db.prepare("UPDATE sf_ob3_commit_items SET status=?,rolled_at=? WHERE item_id=?").run(
        same ? "rolled_back" : "skipped_edited", ts, item.item_id);
    }
    db.prepare("UPDATE sf_ob3_commit_batches SET status='rolled_back',removed_count=?,skipped_count=? WHERE batch_id=?")
      .run(removedCount, skippedEditedItems.length, batchId);
    const notices = detachedCredentialCount ? [`已解除 ${detachedCredentialCount} 个凭据关联，全局凭据已保留。`] : [];
    audit(db, ts, "onboarding_rollback", batchId, attr, { removedCount, skippedEditedItems, detachedCredentialCount, notices });
    return { rolledBack: true as const, removedCount, removedWorklineCount, removedSessionCount, skippedEditedItems, detachedCredentialCount, notices };
  });
}
