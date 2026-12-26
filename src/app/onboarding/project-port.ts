import type { SuperfishEngine } from "../../domain/engine.ts";
import type { OnboardingDraft, OnboardingSessionSummary } from "../../domain/onboarding/types.ts";
import { sha256Hex } from "../../domain/hashing.ts";
import { inImmediateTx, type SqlDatabase } from "../../storage/sqlite-engine.ts";
import type { OwnerAttribution4 } from "./drafts-service.ts";
import { OnboardingError } from "./scan-service.ts";

type Engine = Pick<SuperfishEngine, "createProject" | "createStream" | "getProjectDetail" |
  "getSessionByHostId" | "upsertSession" | "claimSessionToProject" | "deleteProject">;
type Receipt = { projectKey: string; title: string; streamCount: number; sessionCount: number };
export interface OnboardingProjectPort {
  /** Same control connection as the drafts service; nested engine writes use savepoints. */
  create(key: string, draft: OnboardingDraft, attr: OwnerAttribution4): Receipt;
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
      return { projectKey, title: p.name, streamCount: streams.length, sessionCount: sessions.length };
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
    const valid = new Set((JSON.parse(String(scan.sessions_json)) as OnboardingSessionSummary[]).map(s => s.sessionId));
    const existing = db.prepare("SELECT batch_id,status FROM sf_ob3_commit_batches WHERE run_id=? LIMIT 1").get(runId);
    let createdProjects: Receipt[] = [];
    if (existing) {
      if (existing.batch_id !== batchId || existing.status !== "active") {
        throw new OnboardingError("BATCH_ALREADY_CONFIRMED", "本批已处理，请重新扫描后再确认。", 409);
      }
      createdProjects = db.prepare("SELECT snapshot_json FROM sf_ob3_commit_items WHERE batch_id=? ORDER BY rowid").all(batchId)
        .map(row => JSON.parse(String(row.snapshot_json)) as Receipt);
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
      message: `已创建 ${createdProjects.length} 个项目` + (stale.length ? `，另有 ${stale.length} 项已失效，已跳过。` : "。") };
  });
}
export function rollbackRealDrafts(db: SqlDatabase, port: OnboardingProjectPort | undefined, batchId: string,
  attr: OwnerAttribution4, verified: boolean, ts: string) {
  const service = portOrFail(port);
  if (!verified) throw new OnboardingError("OWNER_CONFIRM_REQUIRED", "撤回正式项目需要本人再次确认。", 403);
  return inImmediateTx(db, () => {
    const skippedEditedItems: { label: string; reason: string }[] = [];
    let removedCount = 0, removedSessionCount = 0, removedWorklineCount = 0;
    for (const item of db.prepare("SELECT * FROM sf_ob3_commit_items WHERE batch_id=? AND status='active'").all(batchId)) {
      const key = String(item.project_key);
      const same = service.fingerprint(key) === item.snapshot_hash;
      if (same) {
        const receipt = JSON.parse(String(item.snapshot_json)) as Receipt;
        service.remove(key, attr, verified);
        removedCount++; removedSessionCount += receipt.sessionCount; removedWorklineCount += receipt.streamCount;
      } else skippedEditedItems.push({ label: String(item.label), reason: "已改变或无法核实，保留原项目及会话" });
      db.prepare("UPDATE sf_ob3_commit_items SET status=?,rolled_at=? WHERE item_id=?").run(
        same ? "rolled_back" : "skipped_edited", ts, item.item_id);
    }
    db.prepare("UPDATE sf_ob3_commit_batches SET status='rolled_back',removed_count=?,skipped_count=? WHERE batch_id=?")
      .run(removedCount, skippedEditedItems.length, batchId);
    audit(db, ts, "onboarding_rollback", batchId, attr, { removedCount, skippedEditedItems });
    return { rolledBack: true as const, removedCount, removedWorklineCount, removedSessionCount, skippedEditedItems };
  });
}
