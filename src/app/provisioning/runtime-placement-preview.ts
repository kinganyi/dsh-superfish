import { createHash, randomUUID } from "node:crypto";
import { inImmediateTx, type SqlDatabase } from "../../storage/sqlite-engine.js";
import type { ProvisioningAudit } from "./partner-onboarding-saga.js";

export type PlacementMode = "session_override" | "bot_default";
export type Placement = { device: string; agent: string; model: string };
export type SessionPlacement = Placement & { busy: boolean };
export interface PlacementSelection {
  targetSessionUids: string[];
  currentBySession: Record<string, SessionPlacement>;
  proposed: Partial<Placement>;
  mode: PlacementMode;
  scopeKey?: string;
}
export interface PreviewInput extends PlacementSelection {
  actor: string;
  audit?: ProvisioningAudit;
}
export interface ApplyPreviewInput extends PlacementSelection {
  previewToken: string;
  actor?: string;
  audit?: ProvisioningAudit;
  applyToBusy?: boolean;
  confirmBotDefault?: boolean;
  nowMs?: number;
}
export interface PreviewItem {
  sessionUid: string;
  current: SessionPlacement | null;
  proposed: Placement | null;
  willApply: boolean;
  skipReason?: string;
}
export interface PreviewResult {
  previewToken: string;
  selectionHash: string;
  mode: PlacementMode;
  requireExplicitConfirm: boolean;
  scopeDescription: string;
  summary: { targetCount: number; effectiveCount: number; skippedBusyCount: number; blockedCount: number };
  items: PreviewItem[];
}
type Refusal = { ok: false; code: "PREVIEW_STALE_OR_CONSUMED" | "PREVIEW_EXPIRED" | "PREVIEW_SELECTION_CHANGED"
  | "BOT_DEFAULT_CONFIRM_REQUIRED" };
type Skipped = { sessionUid: string; reason: string };
export type ApplyPreviewResult = Refusal | {
  ok: boolean;
  code?: "PLACEMENT_APPLY_FAILED";
  applied: string[];
  skipped: Skipped[];
  mode: PlacementMode;
  scopeDescription: string;
};

type ApplyPort = (sessionUid: string, patch: Partial<Placement>) => void;
export interface PlacementOptions {
  now?: () => number;
  previewTtlMs?: number;
  /** Synchronous ports: return only after the change is real, throw on failure. */
  applySessionConfig?: ApplyPort;
  /** A session override must never silently double as a change to the partner's defaults. */
  applyBotDefault?: ApplyPort;
}

const SCOPE = {
  session_override: "只修改指定会话的运行位置，不改伙伴默认",
  bot_default: "将修改伙伴默认运行位置（需另行显式确认）",
};
const BUSY = "会话正在工作中，本次保持不变";
const UNCHANGED = "设置未变化";
const MISSING = "暂时无法确认会话状态";
const KEYS = ["agent", "device", "model"] as const;
const nonempty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function isPlacementSelection(v: unknown): v is PlacementSelection {
  if (!record(v) || (v.mode !== "session_override" && v.mode !== "bot_default") ||
      !Array.isArray(v.targetSessionUids) || !v.targetSessionUids.length || !v.targetSessionUids.every(nonempty) ||
      !record(v.currentBySession) || !record(v.proposed) || (v.scopeKey !== undefined && !nonempty(v.scopeKey))) return false;
  return Object.entries(v.proposed).every(([key, value]) =>
    KEYS.some(k => k === key) && (value === undefined || nonempty(value)));
}

function selection(input: PlacementSelection) {
  if (!isPlacementSelection(input)) throw new Error("INVALID_PLACEMENT_SELECTION");
  const proposed: Partial<Placement> = {};
  for (const key of KEYS) {
    const value = input.proposed[key];
    if (Object.hasOwn(input.proposed, key) && value !== undefined) proposed[key] = value;
  }
  const targets = [...new Set(input.targetSessionUids)];
  const payload = {
    targetSessionUids: [...targets].sort(), proposed, mode: input.mode, scopeKey: input.scopeKey ?? "",
  };
  const selectionHash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  return { payload, selectionHash, targets };
}

function assess(sessionUid: string, currentBySession: PlacementSelection["currentBySession"],
  patch: Partial<Placement>, applyToBusy: boolean): PreviewItem {
  const value = Object.hasOwn(currentBySession, sessionUid) ? currentBySession[sessionUid] : null;
  if (!value || typeof value.busy !== "boolean" || !KEYS.every(key => typeof value[key] === "string")) {
    return { sessionUid, current: null, proposed: null, willApply: false, skipReason: MISSING };
  }
  const { device, agent, model, busy } = value;
  const current = { device, agent, model, busy };
  const proposed = { device, agent, model, ...patch };
  const reason = busy && !applyToBusy ? BUSY : KEYS.every(key => proposed[key] === current[key]) ? UNCHANGED : null;
  return { sessionUid, current, proposed, willApply: !reason, ...(reason && { skipReason: reason }) };
}

type Reservation = { items: PreviewItem[]; patch: Partial<Placement>; mode: PlacementMode; token: string };
const stale = (): Refusal => ({ ok: false, code: "PREVIEW_STALE_OR_CONSUMED" });

export class RuntimePlacementPreview {
  private readonly now: () => number;
  private readonly ttl: number;

  constructor(private readonly db: SqlDatabase, private readonly opts: PlacementOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.ttl = opts.previewTtlMs ?? 60_000;
    if (!Number.isSafeInteger(this.ttl) || this.ttl < 0) throw new Error("INVALID_PREVIEW_TTL");
  }

  preview(input: PreviewInput): PreviewResult {
    if (!nonempty(input.actor)) throw new Error("INVALID_PREVIEW_ACTOR");
    const { payload, selectionHash, targets } = selection(input);
    const scope = input.scopeKey ?? input.actor;
    const mode = payload.mode;
    const previewToken = `pv_${randomUUID()}`;
    const items = targets.map(uid => assess(uid, input.currentBySession, payload.proposed, false));
    const effectiveCount = items.filter(item => item.willApply).length;
    const skippedBusyCount = items.filter(item => item.skipReason === BUSY).length;
    const payloadJson = JSON.stringify({ ...payload, actor: input.actor, audit: input.audit });
    // Only the preview ledger changes here. No session or partner is updated.
    inImmediateTx(this.db, () => {
      const now = this.now();
      const previous = this.db.prepare(`UPDATE sf_placement_previews SET status='superseded'
        WHERE scope_key=? AND status='active'`).run(scope);
      if (Number(previous.changes) > 1) throw new Error("AMBIGUOUS_PREVIEW_SCOPE");
      this.db.prepare(`INSERT INTO sf_placement_previews
        (preview_token,scope_key,selection_hash,mode,payload_json,status,created_at_ms,expires_at_ms)
        VALUES (?,?,?,?,?,'active',?,?)`).run(previewToken, scope, selectionHash, mode, payloadJson, now, now + this.ttl);
    });
    return {
      previewToken, selectionHash, mode, scopeDescription: SCOPE[mode], requireExplicitConfirm: mode === "bot_default",
      summary: { targetCount: items.length, effectiveCount, skippedBusyCount,
        blockedCount: items.length - effectiveCount - skippedBusyCount }, items,
    };
  }

  private transition(token: string, status: "expired" | "superseded" | "consumed"): boolean {
    const result = this.db.prepare(`UPDATE sf_placement_previews SET status=? WHERE preview_token=? AND status='active'`)
      .run(status, token);
    return Number(result.changes) === 1;
  }

  private reserve(input: ApplyPreviewInput): Reservation | Refusal {
    const token = input.previewToken;
    return inImmediateTx(this.db, () => {
      const row = this.db.prepare(`SELECT selection_hash,expires_at_ms,payload_json FROM sf_placement_previews
        WHERE preview_token=? AND status='active'`).get(token);
      if (!row) return stale();
      const { actor } = JSON.parse(String(row.payload_json)) as { actor: string };
      if (input.actor !== undefined && input.actor !== actor) return stale();
      const now = input.nowMs ?? this.now();
      if (!Number.isSafeInteger(now)) throw new Error("INVALID_PREVIEW_TIME");
      if (now > Number(row.expires_at_ms)) {
        return this.transition(token, "expired") ? { ok: false, code: "PREVIEW_EXPIRED" } : stale();
      }
      const { payload, selectionHash, targets } = selection(input);
      if (selectionHash !== row.selection_hash) {
        return this.transition(token, "superseded") ? { ok: false, code: "PREVIEW_SELECTION_CHANGED" } : stale();
      }
      if (payload.mode === "bot_default" && input.confirmBotDefault !== true) {
        return { ok: false, code: "BOT_DEFAULT_CONFIRM_REQUIRED" };
      }
      if (!this.transition(token, "consumed")) return stale();
      // Re-evaluate live state, not the busy flags from the preview. Reserve
      // every receipt before calling out, so re-entry cannot switch twice.
      const items = targets.map(uid => assess(uid, input.currentBySession, payload.proposed, input.applyToBusy === true));
      const insert = this.db.prepare(`INSERT INTO sf_placement_changes
        (change_id,preview_token,session_uid,mode,from_json,to_json,applied_ok,note,actor,created_at,audit_json)
        VALUES (?,?,?,?,?,?,0,?,?,?,?)`);
      const createdAt = new Date(now).toISOString();
      for (const item of items) {
        insert.run(`pc_${randomUUID()}`, token, item.sessionUid, payload.mode,
          JSON.stringify(item.current), JSON.stringify(item.proposed), item.skipReason ?? "PENDING", actor, createdAt,
          JSON.stringify({ ...input.audit, applyToBusy: input.applyToBusy === true, confirmBotDefault: input.confirmBotDefault === true }));
      }
      return { items, patch: payload.proposed, mode: payload.mode, token };
    });
  }

  applyPreview(input: ApplyPreviewInput): ApplyPreviewResult {
    if (this.db.isTransaction) throw new Error("PLACEMENT_REQUIRES_COMMITTED_STATE");
    const reservation = this.reserve(input);
    if ("code" in reservation) return reservation;
    const { mode, items, patch, token } = reservation;
    const apply = mode === "bot_default" ? this.opts.applyBotDefault : this.opts.applySessionConfig;
    const applied: string[] = [];
    const skipped: Skipped[] = [];
    let failed = false;
    for (const { sessionUid, skipReason } of items) {
      if (skipReason) {
        skipped.push({ sessionUid, reason: skipReason });
        continue;
      }
      let note: string | null = null;
      if (!apply) note = "尚未连接运行位置设置服务";
      else {
        try {
          const result: unknown = apply(sessionUid, { ...patch });
          // TypeScript permits async functions in void slots. An unresolved
          // operation is not proof of success for this synchronous contract.
          if (result && typeof (result as PromiseLike<unknown>).then === "function") {
            void Promise.resolve(result).catch(() => undefined);
            note = "尚未确认运行位置是否更新";
          }
        } catch {
          note = "运行位置更新失败";
        }
      }
      inImmediateTx(this.db, () => {
        const result = this.db.prepare(`UPDATE sf_placement_changes SET applied_ok=?,note=?
          WHERE preview_token=? AND session_uid=? AND applied_ok=0 AND note='PENDING'`)
          .run(note ? 0 : 1, note, token, sessionUid);
        if (Number(result.changes) !== 1) throw new Error("PLACEMENT_RECEIPT_CONFLICT");
      });
      if (note) {
        failed = true;
        skipped.push({ sessionUid, reason: note });
      } else applied.push(sessionUid);
    }
    return { ok: !failed, ...(failed && { code: "PLACEMENT_APPLY_FAILED" as const }),
      applied, skipped, mode, scopeDescription: SCOPE[mode] };
  }
}
