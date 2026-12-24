import { randomUUID } from "node:crypto";
import {
  afterMinutes, auditContinuity, checkSubjectId, checkText, evaluateNudge, isoTime, readRule, reasonZh, requireInput, saveRule,
  type AttentionOptions, type NudgeDecision, type NudgeInput, type SubjectKind,
} from "../app/self-continuity/continuity-policy.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";

type Surface = "home" | "pet" | "dsh";
export interface SelfFocus {
  subjectKind: SubjectKind | "none";
  subjectId: string | null;
  title: string | null;
  sourceSurface: Surface | null;
  lastEvidenceAt: string | null;
  revision: number;
}
export interface SetFocusInput {
  actor: string;
  subjectKind: SubjectKind;
  subjectId: string;
  title: string | null;
  sourceSurface: Surface;
  lastEvidenceAt?: string | null;
  expectedRevision?: number;
}
interface PromiseInput {
  actor: string;
  content: string;
  dueAt?: string | null;
  sourceRef?: string | null;
  promiseId?: string;
}
interface SubjectChange { subjectId: string; actor: string; nowIso?: string }
interface OpenPromise {
  promiseId: string; content: string; status: "open"; actor: string;
  dueAt: string | null; sourceRef: string | null; createdAt: string;
}
interface AttentionEvent extends Pick<NudgeDecision, "decision" | "reasonCode"> {
  eventId: string; subjectId: string; actor: string; createdAt: string;
}
const emptyFocus: SelfFocus = {
  subjectKind: "none", subjectId: null, title: null, lastEvidenceAt: null, sourceSurface: null, revision: 0,
};

export class SelfContinuityStore {
  private readonly db: SqlDatabase;
  private readonly options: AttentionOptions;

  constructor(db: SqlDatabase, options: AttentionOptions = {}) {
    this.db = db;
    this.options = options;
  }

  getFocus(): SelfFocus {
    const row = this.db.prepare(`SELECT subject_kind AS subjectKind, subject_id AS subjectId, title,
      last_evidence_at AS lastEvidenceAt, source_surface AS sourceSurface, revision
      FROM sf_self_focus WHERE focus_key='main'`).get();
    return row ? row as unknown as SelfFocus : { ...emptyFocus };
  }

  setFocus(input: SetFocusInput) {
    const { subjectId, subjectKind, title, sourceSurface, lastEvidenceAt, actor, expectedRevision } = input;
    requireInput(["handoff", "grant", "artifact", "question"].includes(subjectKind));
    requireInput(["home", "pet", "dsh"].includes(sourceSurface));
    checkSubjectId(subjectId);
    if (title !== null) checkText(title, 512);
    return this.writeFocus({ subjectId, subjectKind, title, sourceSurface,
      lastEvidenceAt: lastEvidenceAt == null ? null : isoTime(lastEvidenceAt) }, actor, expectedRevision);
  }

  clearFocus(actor: string, expectedRevision?: number) {
    return this.writeFocus(emptyFocus, actor, expectedRevision);
  }

  private writeFocus(next: Omit<SelfFocus, "revision">, actor: string, expectedRevision?: number) {
    checkText(actor);
    requireInput(expectedRevision === undefined || (Number.isSafeInteger(expectedRevision) && expectedRevision >= 0));
    const now = new Date().toISOString();
    const action = next.subjectKind === "none" ? "focus.clear" : "focus.set";
    return inImmediateTx(this.db, () => {
      const current = this.getFocus();
      const revision = expectedRevision ?? current.revision;
      const values = [next.subjectKind, next.subjectId, next.title, next.lastEvidenceAt, next.sourceSurface, now];
      const write = revision === 0
        ? this.db.prepare(`INSERT INTO sf_self_focus
            (focus_key,subject_kind,subject_id,title,last_evidence_at,source_surface,updated_at)
            VALUES ('main',?,?,?,?,?,?) ON CONFLICT(focus_key) DO NOTHING`).run(...values)
        : this.db.prepare(`UPDATE sf_self_focus SET subject_kind=?,subject_id=?,title=?,last_evidence_at=?,
            source_surface=?,updated_at=?,revision=revision+1 WHERE focus_key='main' AND revision=?`).run(...values, revision);
      const targetId = next.subjectId ?? current.subjectId ?? "main";
      if (Number(write.changes) !== 1) {
        auditContinuity(this.db, actor, now, action, targetId, "FOCUS_REVISION_CONFLICT", "deny");
        return { ok: false, code: "FOCUS_REVISION_CONFLICT" } as const;
      }
      auditContinuity(this.db, actor, now, action, targetId, `revision:${revision + 1}`);
      return { ok: true, ...next, revision: revision + 1 } as const;
    });
  }

  addPromise(input: PromiseInput) {
    const { actor, promiseId = randomUUID(), content, sourceRef = null } = input;
    checkText(actor);
    checkText(promiseId);
    checkText(content, 4096);
    if (sourceRef !== null) checkText(sourceRef, 2048);
    const dueAt = input.dueAt == null ? null : isoTime(input.dueAt);
    const now = new Date().toISOString();
    return inImmediateTx(this.db, () => {
      const write = this.db.prepare(`INSERT INTO sf_self_promises
        (promise_id,content,due_at,status,source_ref,actor,created_at) VALUES (?,?,?,'open',?,?,?)
        ON CONFLICT(promise_id) DO NOTHING`).run(promiseId, content, dueAt, sourceRef, actor, now);
      if (Number(write.changes) !== 1) {
        auditContinuity(this.db, actor, now, "promise.add", promiseId, "PROMISE_ALREADY_EXISTS", "deny");
        return { ok: false, code: "PROMISE_ALREADY_EXISTS" } as const;
      }
      auditContinuity(this.db, actor, now, "promise.add", promiseId, "open");
      return { ok: true, promiseId, status: "open" } as const;
    });
  }

  markKept(promiseId: string, actor: string) { return this.resolvePromise(promiseId, "kept", actor); }
  releasePromise(promiseId: string, actor: string) { return this.resolvePromise(promiseId, "released", actor); }

  private resolvePromise(promiseId: string, status: "kept" | "released", actor: string) {
    checkText(promiseId);
    checkText(actor);
    const now = new Date().toISOString();
    return inImmediateTx(this.db, () => {
      const write = this.db.prepare(`UPDATE sf_self_promises SET status=?,resolved_at=?
        WHERE promise_id=? AND status='open'`).run(status, now, promiseId);
      if (Number(write.changes) !== 1) {
        const exists = this.db.prepare("SELECT 1 FROM sf_self_promises WHERE promise_id=?").get(promiseId);
        const code = exists ? "PROMISE_NOT_OPEN" : "PROMISE_NOT_FOUND";
        auditContinuity(this.db, actor, now, "promise.resolve", promiseId, code, "deny");
        return { ok: false, code } as const;
      }
      auditContinuity(this.db, actor, now, "promise.resolve", promiseId, status);
      return { ok: true, promiseId, status, resolvedAt: now } as const;
    });
  }

  listOpenPromises() {
    return this.db.prepare(`SELECT promise_id AS promiseId,content,due_at AS dueAt,status,source_ref AS sourceRef,
      actor,created_at AS createdAt FROM sf_self_promises WHERE status='open'
      ORDER BY due_at ASC NULLS LAST,created_at,promise_id`).all() as unknown as OpenPromise[];
  }

  evaluateNudge(input: NudgeInput) { return evaluateNudge(this.db, input, this.options); }

  setMutedUntil(input: SubjectChange & { mutedUntil: string | null }) {
    const { actor, subjectId } = input;
    const now = isoTime(input.nowIso ?? new Date().toISOString());
    const mutedUntil = input.mutedUntil === null ? null : isoTime(input.mutedUntil);
    return inImmediateTx(this.db, () => {
      const rule = readRule(this.db, subjectId);
      saveRule(this.db, subjectId, now, rule, { mutedUntil });
      auditContinuity(this.db, actor, now, "subject.mute", subjectId, mutedUntil ?? "unmuted");
      return { ok: true, subjectId, mutedUntil } as const;
    });
  }

  applyCorrection(input: SubjectChange & { correctionNote: string }) {
    const { subjectId, actor, correctionNote } = input;
    checkText(correctionNote, 2048);
    const now = isoTime(input.nowIso ?? new Date().toISOString());
    const protection = afterMinutes(now, this.options.correctionCooldownMinutes ?? 24 * 60);
    return inImmediateTx(this.db, () => {
      const rule = readRule(this.db, subjectId);
      const cooldownUntil = rule.cooldownUntil && isoTime(rule.cooldownUntil) > protection ? rule.cooldownUntil : protection;
      const suppressCount = rule.suppressCount + 1;
      saveRule(this.db, subjectId, now, rule, { correctionNote, cooldownUntil, suppressCount });
      auditContinuity(this.db, actor, now, "correction.apply", subjectId, "correction_recorded");
      return { ok: true, subjectId, cooldownUntil, suppressCount } as const;
    });
  }

  clearCorrection(input: SubjectChange) {
    const { subjectId, actor } = input;
    const now = isoTime(input.nowIso ?? new Date().toISOString());
    return inImmediateTx(this.db, () => {
      const rule = readRule(this.db, subjectId);
      // Only undo the protective window. Recover the original reminder deadline even if settings have since changed.
      if (rule.correctionNote !== null) {
        const last = this.db.prepare(`SELECT json_extract(detail,'$.cooldownUntil') AS until FROM sf_self_attention_events
          WHERE subject_id=? AND decision='remind' AND created_at=? ORDER BY rowid DESC LIMIT 1`)
          .get(subjectId, rule.lastNudgedAt);
        const deadline = last?.until == null ? null : isoTime(String(last.until));
        saveRule(this.db, subjectId, now, rule, { correctionNote: null,
          cooldownUntil: deadline && deadline > now ? deadline : null });
      }
      auditContinuity(this.db, actor, now, "correction.clear", subjectId, rule.correctionNote ? "cleared" : "unchanged");
      return { ok: true, subjectId, cleared: rule.correctionNote !== null } as const;
    });
  }

  listRecentAttentionEvents(limit = 20) {
    requireInput(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100);
    const rows = this.db.prepare(`SELECT event_id AS eventId, subject_id AS subjectId, decision,
      reason_code AS reasonCode, actor, created_at AS createdAt FROM sf_self_attention_events
      ORDER BY created_at DESC,rowid DESC LIMIT ?`).all(limit) as unknown as AttentionEvent[];
    return rows.map(row => ({ ...row, reasonZh: reasonZh[row.reasonCode] }));
  }
}
