import { randomUUID } from "node:crypto";
import { sha256Hex } from "../../domain/hashing.ts";
import { containsUnredactedCredential, redactCorpusText } from "../../domain/redact.ts";
import { inImmediateTx, type SqlDatabase } from "../../storage/sqlite-engine.ts";
import { OneSelfError } from "./errors.ts";
import type { HomeOwnerGuard, InlineGrantCardView, OwnerAttribution } from "./types.ts";

/** The host enforces tool policy, treats cardId as its idempotency key and acknowledges
 * only a completed effect. A card grants the exact displayed request, once. */
export interface ToolRequest { tool: string; target: string; reason: string; args: Record<string, unknown> }
export type ToolExecutePort = (input: { cardId: string; turnId: string; request: ToolRequest; owner: OwnerAttribution }) =>
  Promise<{ ok: boolean; receiptId?: string; outputText?: string; timedOut?: boolean }> | { ok: boolean; receiptId?: string; outputText?: string; timedOut?: boolean };

/** Maximum UTF-8 byte size of one serialized inline tool request (64 KiB). */
export const ONE_SELF_TOOL_REQUEST_MAX_BYTES = 65_536;

const labels: Record<string, string> = {
  pending: "待你确认", approved: "已批准，尚未执行", denied: "已拒绝", executing: "执行中，等待回执",
  failed: "未收到有效执行回执，请核实结果", interrupted: "执行中断，结果待核实", executed: "已允许 · 已执行",
};
const active = new Set<string>();
const READ_ONLY_TOOL_NAMES = new Set(["read", "glob", "grep", "read_image", "web_fetch", "web_search"]);

/** Validate and serialize a tool request verbatim, throwing coded errors instead of truncating. */
export function serializeToolRequest(request: ToolRequest): string {
  const { tool, target, reason, args } = request;
  if (![tool, target, reason].every(v => typeof v === "string" && v.trim() && v.length <= 512) ||
      !/^[\w.:-]{1,120}$/.test(tool) || !args || Array.isArray(args) || typeof args !== "object") {
    throw new OneSelfError("INVALID_TOOL_REQUEST", "工具请求字段格式不正确。", 400);
  }
  let serialized: string;
  try {
    serialized = JSON.stringify({ tool, target, reason, args });
  } catch {
    throw new OneSelfError("INVALID_TOOL_REQUEST", "工具参数无法序列化为 JSON。", 400);
  }
  if (typeof serialized !== "string" || Buffer.byteLength(serialized, "utf8") > ONE_SELF_TOOL_REQUEST_MAX_BYTES) {
    throw new OneSelfError("PAYLOAD_TOO_LARGE", "工具参数超过 64KB 上限，未发起授权。", 413);
  }
  if (containsUnredactedCredential(serialized)) {
    throw new OneSelfError("INVALID_TOOL_REQUEST", "工具参数含敏感凭据，不能发起授权。", 400);
  }
  return serialized;
}
export class InlineTools {
  constructor(private readonly db: SqlDatabase, private readonly now: () => string, private readonly execute?: ToolExecutePort,
    private readonly preview = false, private readonly verifyOwner?: HomeOwnerGuard) {
    // An approval survives restart. Only a lost in-flight invocation has an unknown outcome.
    for (const row of db.prepare("SELECT card_id FROM sf_os_inline_cards WHERE status='executing'").all()) {
      if (!active.has(String(row.card_id))) db.prepare("UPDATE sf_os_inline_cards SET status='interrupted' WHERE card_id=? AND status='executing'").run(row.card_id);
    }
  }
  create(turn: string, request: ToolRequest) {
    const serialized = serializeToolRequest(request);
    const { tool, target, reason, args } = request;
    const id = `${this.preview ? "preview_" : ""}card_${randomUUID()}`;
    const options = [{ action: "allow_once", label: "允许这一次" }, { action: "deny", label: "拒绝" }];
    if (this.preview) options.splice(1, 0, { action: "allow_session", label: "本会话内同类都允许" });
    const impact = READ_ONLY_TOOL_NAMES.has(tool)
      ? "只读取目标内容一次，不授予后续权限"
      : "按所列参数执行一次，可能修改文件或运行命令";
    this.db.prepare(`INSERT INTO sf_os_inline_cards(card_id,turn_id,status,title,action_human_text,reason_text,impact_text,
      target_name,target_desc,options_json,created_at) VALUES(?,?,'pending',?,?,?,?,?,?,?,?)`).run(id, turn, `授权请求：${tool}`,
        `${tool} → ${target}`, reason, impact, target, JSON.stringify(args), JSON.stringify(options), this.now());
    this.db.prepare("UPDATE sf_os_chat_turns SET card_id=? WHERE turn_id=?").run(id, turn);
    this.db.prepare("UPDATE sf_os_main_messages SET card_id=?,meta_json=? WHERE turn_id=? AND role='assistant' AND kind='streaming'")
      .run(id, serialized, turn);
  }
  card(id: string): InlineGrantCardView | null {
    const r = this.db.prepare("SELECT * FROM sf_os_inline_cards WHERE card_id=?").get(id);
    if (!r) return null;
    const status = String(r.status);
    const receipt = status === "executed" ? this.db.prepare(`SELECT json_extract(detail_json,'$.receiptId') id FROM sf_os_audit_log
      WHERE category='home_inline_execute' AND action='executed' AND target_id=?`).get(id) : null;
    return { cardId: id, turnId: String(r.turn_id), status, statusLabel: labels[status] ?? "历史决定，执行结果未核实",
      receiptId: receipt?.id ? String(receipt.id) : null, title: String(r.title), actionHumanText: String(r.action_human_text),
      reasonText: String(r.reason_text), impactText: String(r.impact_text), targetName: String(r.target_name),
      targetDesc: String(r.target_desc), options: JSON.parse(String(r.options_json)),
      createdAt: String(r.created_at), decidedAt: r.decided_at ? String(r.decided_at) : null };
  }
  private requireCard(cardId: string, owner: OwnerAttribution) {
    if (!this.verifyOwner?.(owner)) throw new OneSelfError("OWNER_REQUIRED", "请本人确认。", 403);
    const card = this.card(cardId);
    if (!card || cardId.startsWith("preview_") !== this.preview) throw new OneSelfError("INLINE_CARD_NOT_FOUND", "这张授权卡不存在。", 404);
    return card;
  }
  private request(card: InlineGrantCardView) {
    const row = this.db.prepare(`SELECT meta_json FROM sf_os_main_messages WHERE turn_id=? AND card_id=? AND role='assistant'
      AND kind='inline_grant'`).get(card.turnId, card.cardId);
    try {
      const request = JSON.parse(String(row?.meta_json)) as ToolRequest;
      const serialized = serializeToolRequest(request);
      if (serialized === row?.meta_json && `${request.tool} → ${request.target}` === card.actionHumanText &&
          card.targetName === request.target && card.reasonText === request.reason && card.targetDesc === JSON.stringify(request.args)) {
        return { request, digest: sha256Hex(serialized) };
      }
    } catch { /* missing or historical request */ }
    throw new OneSelfError("TOOL_REQUEST_CHANGED", "请求与展示内容不一致，请重新发起。", 409);
  }
  private record(card: InlineGrantCardView, owner: OwnerAttribution, category: string, action: string, status: string,
    receiptId: string | null, digest?: string, outputText?: string) {
    const detail = JSON.stringify({ status, receiptId, digest });
    this.db.prepare(`INSERT INTO sf_os_audit_log(audit_id,ts,category,action,target_id,actor,on_behalf_of,recorded_by,delegation_ref,detail_json)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(), this.now(), category, action, card.cardId, owner.actor, owner.onBehalfOf,
        owner.recordedBy, owner.delegationRef, detail);
    this.db.prepare(`INSERT INTO sf_os_main_messages(message_id,turn_id,role,text,kind,card_id,created_at,meta_json)
      VALUES(?,?,'assistant',?,'inline_decision',?,?,?)`).run(randomUUID(), card.turnId, labels[status]!, card.cardId, this.now(), detail);
    return {
      ok: status !== "failed" && status !== "interrupted", cardId: card.cardId, turnId: card.turnId, status, statusLabel: labels[status]!, receiptId,
      ...(outputText !== undefined ? { outputText } : {}),
    };
  }
  decide(cardId: string, action: string, owner: OwnerAttribution) {
    if (!["allow", "allow_once", "deny"].includes(action) && !(this.preview && action === "allow_session")) {
      throw new OneSelfError("INLINE_CARD_INVALID_ACTION", "只能逐次批准或拒绝。");
    }
    return inImmediateTx(this.db, () => {
      const card = this.requireCard(cardId, owner);
      const status = action === "deny" ? "denied" : "approved";
      const claimed = this.db.prepare("UPDATE sf_os_inline_cards SET status=?,decided_at=? WHERE card_id=? AND status='pending'")
        .run(status, this.now(), cardId);
      if (!claimed.changes) throw new OneSelfError("INLINE_CARD_ALREADY_DECIDED", "这张授权卡已经处理过了。", 409);
      return this.record(card, owner, "home_inline_decide", action, status, null, status === "approved" ? this.request(card).digest : undefined);
    });
  }
  async run(cardId: string, owner: OwnerAttribution) {
    const { card, request, digest } = inImmediateTx(this.db, () => {
      const card = this.requireCard(cardId, owner);
      if (card.status !== "approved") throw new OneSelfError("TOOL_NOT_APPROVED", "此操作未获批准或已处理。", 409);
      const { request, digest } = this.request(card);
      const approval = this.db.prepare(`SELECT actor,json_extract(detail_json,'$.digest') digest FROM sf_os_audit_log
        WHERE category='home_inline_decide' AND target_id=? AND action IN ('allow_once','allow','allow_session')`).get(cardId);
      if (approval?.actor !== owner.actor || approval.digest !== digest) throw new OneSelfError("TOOL_APPROVAL_MISMATCH", "未找到匹配的批准记录。", 409);
      if (!this.execute) throw new OneSelfError("TOOL_NOT_CONFIGURED", "工具尚未配置，未执行。", 503);
      const claimed = this.db.prepare("UPDATE sf_os_inline_cards SET status='executing' WHERE card_id=? AND status='approved'").run(cardId);
      if (!claimed.changes) throw new OneSelfError("TOOL_RESULT_CONFLICT", "操作已处理。", 409);
      return { card, request, digest };
    });
    active.add(cardId);
    let receiptId: string | null = null;
    let outputText: string | undefined;
    let timedOut = false;
    try {
      const r = await this.execute!({ cardId, turnId: card.turnId, request, owner: { ...owner } });
      timedOut = r?.timedOut === true;
      if (r && typeof r.outputText === "string" && r.outputText.trim()) {
        outputText = redactCorpusText(r.outputText, 6000).storedText;
      }
      if (r?.ok === true && typeof r.receiptId === "string" && r.receiptId.trim() && r.receiptId.length <= 256 && !containsUnredactedCredential(r.receiptId)) {
        receiptId = r.receiptId;
      }
    } catch { /* Never retry ambiguous side effects or expose tool exceptions. */ }
    finally { active.delete(cardId); }
    const status = receiptId ? "executed" : timedOut ? "interrupted" : "failed";
    if (status === "interrupted" && !outputText) outputText = "执行结果未确认，请先核实实际状态。";
    return inImmediateTx(this.db, () => {
      const updated = this.db.prepare("UPDATE sf_os_inline_cards SET status=? WHERE card_id=? AND status='executing'").run(status, cardId);
      if (!updated.changes) throw new OneSelfError("TOOL_RESULT_CONFLICT", "执行结果需要再次核实。", 409);
      return this.record(card, owner, "home_inline_execute", status, status, receiptId, digest, outputText);
    });
  }
}
