/**
 * Owner decision for a pending SuperFish companion proposal. Text/kind/dueAt come only from the
 * stored assistant message. Retained as a trusted in-process helper; the desktop pairing HTTP
 * write route is retired (410) and this module must not be wired to it.
 */
import { CompanionError, type CompanionRecord } from "../domain/companion.ts";
import type { CompanionStore } from "../storage/companion-store.ts";

export interface DesktopProposalRequest {
  readonly messageId: string;
  readonly decision: "save" | "dismiss";
  /** Owner-chosen retention for an ordinary memory being saved; never read from the model proposal. */
  readonly validUntil?: string | null;
}

export type DesktopProposalResult =
  | { readonly decision: "saved"; readonly record: CompanionRecord }
  | { readonly decision: "dismissed"; readonly messageId: string; readonly dismissedAt: string };

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

export function parseDesktopProposalRequest(value: unknown): DesktopProposalRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new CompanionError("INVALID", "确认请求格式无效。");
  const body = value as Record<string, unknown>;
  if (typeof body.messageId !== "string" || !ID.test(body.messageId)) throw new CompanionError("INVALID", "messageId 无效。");
  if (body.decision !== "save" && body.decision !== "dismiss") throw new CompanionError("INVALID", "decision 只能是 save 或 dismiss。");
  let validUntil: string | null | undefined;
  if (body.validUntil !== undefined) {
    if (body.decision !== "save") throw new CompanionError("INVALID", "忽略建议时不能设置保留期限。");
    if (body.validUntil !== null
        && (typeof body.validUntil !== "string" || !body.validUntil.trim() || body.validUntil.length > 40)) {
      throw new CompanionError("INVALID", "保留期限无效。");
    }
    validUntil = body.validUntil === null ? null : body.validUntil;
  }
  return { messageId: body.messageId, decision: body.decision, ...(validUntil === undefined ? {} : { validUntil }) };
}

export function decideDesktopProposal(store: CompanionStore, input: DesktopProposalRequest): DesktopProposalResult {
  if (input.decision === "dismiss" && input.validUntil !== undefined) {
    throw new CompanionError("INVALID", "忽略建议时不能设置保留期限。");
  }
  if (input.validUntil !== undefined && input.validUntil !== null && typeof input.validUntil !== "string") {
    throw new CompanionError("INVALID", "保留期限无效。");
  }
  const message = store.getMessage(input.messageId);
  if (!message || message.role !== "assistant") throw new CompanionError("NOT_FOUND", "没有找到这条 SuperFish 回复。");
  const pending = message.proposal;
  if (!pending) {
    if (message.savedRecordId) {
      if (input.decision === "dismiss") throw new CompanionError("CONFLICT", "这条建议已经保存，可在 SuperFish 主页管理。");
      const saved = store.getRecord(message.savedRecordId);
      if (saved) return { decision: "saved", record: saved };
    }
    throw new CompanionError("NOT_FOUND", "这条回复没有待确认的建议。");
  }
  if (pending.kind !== "memory" && pending.kind !== "commitment" && pending.kind !== "reflection") {
    throw new CompanionError("INVALID", "这项建议会影响 SuperFish 设置，请使用对应的设置确认入口。");
  }
  if (message.forgotten === true) {
    throw new CompanionError("CONFLICT", "这条消息的内容已被遗忘，不能再处理其中的建议。");
  }
  if (input.decision === "dismiss") {
    if (message.savedRecordId) throw new CompanionError("CONFLICT", "这条建议已经保存，可在 SuperFish 主页管理。");
    const dismissed = store.dismissPendingProposal(input.messageId);
    return { decision: "dismissed", messageId: dismissed.messageId, dismissedAt: dismissed.dismissedAt };
  }
  if (message.proposalDismissed) {
    throw new CompanionError("CONFLICT", "这条建议已被忽略，不能保存。");
  }
  if (pending.kind !== "memory" && input.validUntil !== undefined && input.validUntil !== null) {
    throw new CompanionError("INVALID", "只有记忆可以设置保留期限。");
  }
  // An already-confirmed message returns its existing record from saveRecord's messageId/idempotency check.
  const record = store.saveRecord({
    kind: pending.kind, text: pending.text, messageId: input.messageId,
    ...(pending.kind === "commitment" ? { dueAt: pending.dueAt ?? null } : {}),
    ...(pending.kind === "memory" && input.validUntil !== undefined ? { validUntil: input.validUntil } : {}),
  });
  return { decision: "saved", record };
}
