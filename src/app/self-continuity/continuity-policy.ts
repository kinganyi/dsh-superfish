import { randomUUID } from "node:crypto";
import { inImmediateTx, type SqlDatabase } from "../../storage/sqlite-engine.ts";

export type Urgency = "low" | "normal" | "high";
export type SubjectKind = "handoff" | "grant" | "artifact" | "question";
export interface NudgeInput {
  subjectId: string;
  /** High is reserved for an urgent request for authorization, not a generic priority boost. */
  urgency: Urgency;
  nowIso: string;
  userBusy: boolean;
  doNotDisturbUntil?: string | null;
  actor?: string;
}
export interface AttentionOptions {
  cooldownMinutes?: Partial<Record<Urgency, number>>;
  correctionCooldownMinutes?: number;
}
const defaultMinutes = { low: 60, normal: 20, high: 5 };
export const reasonZh = {
  SUBJECT_MUTED_BY_USER: "你关闭了这件事的提醒",
  RESPECTS_PRIOR_CORRECTION: "你之前纠正过我，这次先不打扰你",
  USER_DO_NOT_DISTURB: "你设置了免打扰",
  COOLDOWN_ACTIVE: "这件事还在冷却时间里，先不打扰你",
  USER_BUSY_LOW_URGENCY: "你正在忙，这件事不急",
  REMIND_ALLOWED: "现在可以提醒你这件事",
} as const;
export type ReasonCode = keyof typeof reasonZh;
export interface NudgeDecision {
  decision: "remind" | "stay_silent";
  reasonCode: ReasonCode;
  reasonZh: string;
  bringBack?: { subjectKind: SubjectKind; subjectId: string };
}

export class ContinuityInputError extends Error {}
export function requireInput(valid: unknown): asserts valid {
  if (!valid) throw new ContinuityInputError("INVALID_INPUT");
}
export function checkText(value: unknown, maxLength = 256): asserts value is string {
  requireInput(typeof value === "string" && value.length <= maxLength && value.trim() && !value.includes("\0"));
}
export function checkSubjectId(id: unknown): asserts id is string {
  checkText(id);
  requireInput(id === id.trim());
}

/** Reject local/ambiguous times and invalid calendar dates. Only canonical UTC instants are persisted. */
export function isoTime(value: string): string {
  requireInput(typeof value === "string" && /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value));
  const time = Date.parse(value);
  const day = value.slice(0, 10);
  requireInput(Number.isFinite(time) && new Date(day).toISOString().slice(0, 10) === day);
  const result = new Date(time).toISOString();
  requireInput(result.length === 24);
  return result;
}
export function afterMinutes(now: string, minutes: number): string {
  requireInput(Number.isFinite(minutes) && minutes > 0 && Number.isSafeInteger(minutes * 60_000));
  const until = new Date(Date.parse(now) + minutes * 60_000);
  requireInput(until.getUTCFullYear() <= 9999);
  return until.toISOString();
}

interface Rule {
  mutedUntil: string | null;
  cooldownUntil: string | null;
  correctionNote: string | null;
  suppressCount: number;
  lastNudgedAt: string | null;
  updatedAt: string | null;
}

/** No clock, database, or side effects. A correction must explain silence even during its protective cooldown. */
export function decideNudge(input: NudgeInput, rule: Partial<Rule> = {}): NudgeDecision {
  checkSubjectId(input.subjectId);
  requireInput(typeof input.urgency === "string" && Object.hasOwn(defaultMinutes, input.urgency) && typeof input.userBusy === "boolean");
  const now = isoTime(input.nowIso);
  const active = (until?: string | null) => until != null && isoTime(until) > now;
  const dnd = active(input.doNotDisturbUntil);
  const silent = (reasonCode: Exclude<ReasonCode, "REMIND_ALLOWED">): NudgeDecision =>
    ({ decision: "stay_silent", reasonCode, reasonZh: reasonZh[reasonCode] });
  if (active(rule.mutedUntil)) return silent("SUBJECT_MUTED_BY_USER");
  if (rule.correctionNote && input.urgency !== "high") return silent("RESPECTS_PRIOR_CORRECTION");
  if (dnd && input.urgency !== "high") return silent("USER_DO_NOT_DISTURB");
  if (active(rule.cooldownUntil)) return silent("COOLDOWN_ACTIVE");
  if (input.userBusy && input.urgency === "low") return silent("USER_BUSY_LOW_URGENCY");
  return { decision: "remind", reasonCode: "REMIND_ALLOWED", reasonZh: reasonZh.REMIND_ALLOWED };
}

export function checkChange(result: { changes: number | bigint }): void {
  if (Number(result.changes) !== 1) throw new Error("CONTINUITY_WRITE_CONFLICT");
}

/** Called inside the same transaction as the mutation. Never copy user text or request metadata into audit. */
export function auditContinuity(db: SqlDatabase, actor: string, now: string, action: string, targetId: string,
  reason: string, decision: "allow" | "deny" = "allow", traceId: string = randomUUID()): void {
  checkText(actor);
  const kind = actor.startsWith("human:") ? "human" : actor.startsWith("system:") ? "system" : "bot";
  checkChange(db.prepare(`INSERT INTO sf_audit
    (audit_id,ts,actor_kind,actor_id,action,target_kind,target_id,decision,reason,trace_id,on_behalf_of,recorded_by,delegation_ref)
    VALUES (?,?,?,?,?,'self_continuity',?,?,?,?,?,'self-continuity',?)`).run(randomUUID(), now, kind, actor,
    `self_continuity.${action}`, targetId, decision, reason, traceId, "human:owner",
    actor === "human:owner" ? `owner-direct:${traceId}` : `self-continuity:${traceId}`));
}

export function readRule(db: SqlDatabase, subjectId: string): Rule {
  checkSubjectId(subjectId);
  const row = db.prepare(`SELECT muted_until AS mutedUntil, cooldown_until AS cooldownUntil, correction_note AS correctionNote,
    suppress_count AS suppressCount, last_nudged_at AS lastNudgedAt, updated_at AS updatedAt
    FROM sf_self_attention_rules WHERE subject_id=?`).get(subjectId);
  return row ? row as unknown as Rule : {
    mutedUntil: null, cooldownUntil: null, correctionNote: null, suppressCount: 0, lastNudgedAt: null, updatedAt: null,
  };
}

/** BEGIN IMMEDIATE protects the read/decision/write sequence; compare the full state for same-tick updates. */
export function saveRule(db: SqlDatabase, subjectId: string, now: string, old: Rule, patch: Partial<Rule>): void {
  const next = { ...old, ...patch };
  const values = [next.mutedUntil, next.cooldownUntil, next.correctionNote, next.suppressCount, next.lastNudgedAt, now, subjectId];
  if (old.updatedAt === null) {
    checkChange(db.prepare(`INSERT INTO sf_self_attention_rules
      (muted_until,cooldown_until,correction_note,suppress_count,last_nudged_at,updated_at,subject_id)
      VALUES (?,?,?,?,?,?,?)`).run(...values));
  } else {
    checkChange(db.prepare(`UPDATE sf_self_attention_rules SET muted_until=?,cooldown_until=?,correction_note=?,
      suppress_count=?,last_nudged_at=?,updated_at=? WHERE subject_id=? AND updated_at=? AND suppress_count=?
      AND muted_until IS ? AND cooldown_until IS ? AND correction_note IS ? AND last_nudged_at IS ?`)
      .run(...values, old.updatedAt, old.suppressCount, old.mutedUntil, old.cooldownUntil, old.correctionNote, old.lastNudgedAt));
  }
}

export function evaluateNudge(db: SqlDatabase, input: NudgeInput, options: AttentionOptions = {}): NudgeDecision {
  const { subjectId, urgency, actor = "system:self-continuity" } = input;
  const now = isoTime(input.nowIso);
  const eventId = randomUUID();
  return inImmediateTx(db, () => {
    const rule = readRule(db, subjectId);
    const result = decideNudge(input, rule);
    let cooldownUntil = rule.cooldownUntil;
    if (result.decision === "remind") {
      cooldownUntil = afterMinutes(now, options.cooldownMinutes?.[urgency] ?? defaultMinutes[urgency]);
      saveRule(db, subjectId, now, rule, { cooldownUntil, lastNudgedAt: now });
      const focus = db.prepare(`SELECT subject_kind FROM sf_self_focus
        WHERE focus_key='main' AND subject_id=? AND subject_kind<>'none'`).get(subjectId);
      if (focus) result.bringBack = { subjectKind: focus.subject_kind as SubjectKind, subjectId };
    } else {
      saveRule(db, subjectId, now, rule, { suppressCount: rule.suppressCount + 1 });
    }
    // Save the actual window, not just urgency: clearing a correction must not reset a separate reminder cooldown.
    checkChange(db.prepare(`INSERT INTO sf_self_attention_events
      (event_id,subject_id,decision,reason_code,detail,actor,created_at) VALUES (?,?,?,?,?,?,?)`)
      .run(eventId, subjectId, result.decision, result.reasonCode, JSON.stringify({ urgency, cooldownUntil }), actor, now));
    auditContinuity(db, actor, now, "nudge.evaluate", subjectId, result.reasonCode, "allow", eventId);
    return result;
  });
}
