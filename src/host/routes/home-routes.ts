import { CompanionError, isCompanionRecordKind, type CompanionRecord, type CompanionRecordInput } from "../../domain/companion.ts";
import {
  CompanionAttemptRuntimeError,
  companionAttemptHttpStatus,
} from "../../app/companion-attempt-runtime.ts";
import {
  COMPANION_MODEL_CALL_OUTCOMES,
  COMPANION_MODEL_CALL_SOURCE_KINDS,
  type CompanionModelCallAuditRecord,
  type CompanionModelCallOutcome,
  type CompanionModelCallSourceKind,
} from "../../domain/companion-model-call-audit.ts";
import type {
  CompanionForgetReport,
  CompanionForgottenThreadSummary,
} from "../../app/companion-forget-service.ts";
import { decideDesktopProposal, parseDesktopProposalRequest } from "../desktop-proposal.ts";
import { SAFE_ID_RE, type RouteContext } from "../route-helpers.ts";

const FORGET_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  FORGET_INVALID: "忘记请求无效，未删除任何内容。",
  FORGET_FORBIDDEN: "忘记请求不能指定调用方身份、状态或归属，未删除任何内容。",
  FORGET_NOT_FOUND: "记录不存在或已被删除。",
  FORGET_CORE_MEMORY_FAILED: "相关核心记忆未能全部处理，记录未删除。",
  FORGET_THREAD_SUMMARY_FAILED: "相关对话摘要未能失效，记录未删除。",
  FORGET_SELF_REVISION_FAILED: "相关自我修订未能全部处理，记录未删除。",
  FORGET_RECORD_DELETE_FAILED: "记录未能删除。",
  FORGET_STORAGE_FAILED: "忘记操作未能完成，未报告成功。",
};
const FORGET_UNKNOWN_CODE = "FORGET_STORAGE_FAILED";
const FORGET_BODY_KEYS: ReadonlySet<string> = new Set(["id", "note"]);

const MODEL_CALL_AUDIT_SOURCE_KINDS: ReadonlySet<string> = new Set(COMPANION_MODEL_CALL_SOURCE_KINDS);
const MODEL_CALL_AUDIT_OUTCOMES: ReadonlySet<string> = new Set(COMPANION_MODEL_CALL_OUTCOMES);

interface ModelCallAuditQuery {
  readonly limit: number;
  readonly sourceKind?: CompanionModelCallSourceKind;
  readonly threadId?: string;
  readonly outcome?: CompanionModelCallOutcome;
}

function parseModelCallAuditQuery(sp: URLSearchParams): ModelCallAuditQuery | null {
  const rawLimit = sp.get("limit");
  let limit = 50;
  if (rawLimit !== null) {
    if (!/^[0-9]+$/.test(rawLimit)) return null;
    limit = Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) return null;
  }
  const rawSourceKind = sp.get("sourceKind");
  if (rawSourceKind !== null && !MODEL_CALL_AUDIT_SOURCE_KINDS.has(rawSourceKind)) return null;
  const rawOutcome = sp.get("outcome");
  if (rawOutcome !== null && !MODEL_CALL_AUDIT_OUTCOMES.has(rawOutcome)) return null;
  const rawThreadId = sp.get("threadId");
  if (rawThreadId !== null && !SAFE_ID_RE.test(rawThreadId)) return null;
  return {
    limit,
    ...(rawSourceKind !== null ? { sourceKind: rawSourceKind as CompanionModelCallSourceKind } : {}),
    ...(rawThreadId !== null ? { threadId: rawThreadId } : {}),
    ...(rawOutcome !== null ? { outcome: rawOutcome as CompanionModelCallOutcome } : {}),
  };
}

/** Field-by-field whitelist for one model-call audit row: no seq, no owner id, no text. */
function modelCallAuditItem(record: CompanionModelCallAuditRecord) {
  return {
    callId: record.callId,
    sourceKind: record.sourceKind,
    sourceId: record.sourceId,
    threadId: record.threadId,
    provider: record.provider,
    model: record.model,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    durationMs: record.durationMs,
    outcome: record.outcome,
    finishKind: record.finishKind,
    errorCode: record.errorCode,
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    cacheReadTokens: record.cacheReadTokens,
    cacheWriteTokens: record.cacheWriteTokens,
    reasoningTokens: record.reasoningTokens,
  };
}

function forgetMessage(code: string): string {
  return FORGET_ERROR_MESSAGES[code] ?? FORGET_ERROR_MESSAGES[FORGET_UNKNOWN_CODE]!;
}

function forgetCode(code: unknown): string {
  return typeof code === "string" && Object.prototype.hasOwnProperty.call(FORGET_ERROR_MESSAGES, code)
    ? code
    : FORGET_UNKNOWN_CODE;
}

function forgetStatus(code: string, partial: boolean): number {
  if (code === "FORGET_INVALID") return 400;
  if (code === "FORGET_FORBIDDEN") return 403;
  if (code === "FORGET_NOT_FOUND") return 404;
  return partial ? 409 : 500;
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    out.push(item);
  }
  return out;
}

/** Rebuild the public forget report field-by-field so a faulty service can never leak extras. */
function safeForgetReport(value: unknown): CompanionForgetReport | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.recordId !== "string" || !isCompanionRecordKind(raw.kind)
    || typeof raw.deleted !== "boolean" || typeof raw.partial !== "boolean") return null;
  const retired = stringArray(raw.retiredCoreMemoryIds);
  const rejected = stringArray(raw.rejectedCoreMemoryProposalIds);
  const forgotten = stringArray(raw.forgottenMessageIds);
  const tainted = raw.taintedSelfRevisionIds === undefined ? [] : stringArray(raw.taintedSelfRevisionIds);
  const rawWarnings = stringArray(raw.warnings);
  if (!retired || !rejected || !forgotten || !tainted || !rawWarnings || !Array.isArray(raw.invalidatedThreads)) return null;
  const warnings = rawWarnings.filter(
    (warning): warning is CompanionForgetReport["warnings"][number] =>
      warning === "DEPENDENCY_STORE_NOT_CONFIGURED" || warning === "FORGET_AUDIT_NOT_RECORDED",
  );
  const invalidatedThreads: CompanionForgottenThreadSummary[] = [];
  for (const entry of raw.invalidatedThreads) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
    const thread = entry as Record<string, unknown>;
    if (typeof thread.threadId !== "string") return null;
    invalidatedThreads.push({
      threadId: thread.threadId,
      ...(typeof thread.summaryId === "string" ? { summaryId: thread.summaryId } : {}),
      ...(typeof thread.version === "number" && Number.isFinite(thread.version) ? { version: thread.version } : {}),
    });
  }
  return {
    recordId: raw.recordId,
    kind: raw.kind,
    deleted: raw.deleted,
    retiredCoreMemoryIds: retired,
    rejectedCoreMemoryProposalIds: rejected,
    forgottenMessageIds: forgotten,
    taintedSelfRevisionIds: tainted,
    invalidatedThreads,
    warnings,
    partial: raw.partial,
    ...(typeof raw.auditId === "string" ? { auditId: raw.auditId } : raw.auditId === null ? { auditId: null } : {}),
  };
}

function id(value: unknown): string {
  if (typeof value !== "string" || !SAFE_ID_RE.test(value)) throw new CompanionError("INVALID", "无效标识。");
  return value;
}

function kind(value: unknown): CompanionRecord["kind"] {
  if (isCompanionRecordKind(value)) return value;
  throw new CompanionError("INVALID", "未知记录类型。");
}

/** Even read access requires a verified owner. No tool, room or BOT inherits this identity. */
export async function tryHandleHomeRoutes(ctx: RouteContext): Promise<boolean> {
  const { method, subpath, sp, seg, res, deps } = ctx;
  if (seg[0] !== "companion") return false;
  if (!ctx.requireOwner()) return true;
  const home = deps.home;
  if (!home) {
    ctx.sendJson(503, false, null, { code: "UNAVAILABLE", message: "个人档案暂时无法打开，请检查控制库。" });
    return true;
  }
  const ok = (data: unknown) => {
    if (!res.destroyed) ctx.sendJson(200, true, data, null);
    return true;
  };
  const { store } = home;
  try {
    if (method === "GET") {
      const page = { offset: Number(sp.get("offset") || 0), limit: Number(sp.get("limit") || 40) };
      const q = sp.get("q")?.trim().slice(0, 160).toWellFormed();
      switch (subpath) {
        case "/companion": return ok(home.snapshot());
        case "/companion/provenance": {
          const view = deps.companionProvenanceView;
          if (!view) return false;
          const recordId = sp.get("recordId");
          if (recordId === null || !SAFE_ID_RE.test(recordId)) {
            ctx.sendJson(400, false, null, { code: "PROVENANCE_INVALID", message: "来源查询的记录标识无效。" });
            return true;
          }
          const result = view.read(recordId);
          if (result === null) {
            ctx.sendJson(404, false, null, { code: "PROVENANCE_NOT_FOUND", message: "未找到该记录的来源信息。" });
            return true;
          }
          return ok(result);
        }
        case "/companion/forget/audit": {
          const audit = deps.companionForgetAuditStore;
          if (!audit) return false;
          const rawLimit = Number(sp.get("limit") || 50);
          const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(Math.floor(rawLimit), 200) : 50;
          return ok({ items: audit.listRecent(limit), count: audit.count() });
        }
        case "/companion/model-call-audit": {
          const audit = deps.companionModelCallAuditStore;
          if (!audit) return false;
          const query = parseModelCallAuditQuery(sp);
          if (!query) {
            ctx.sendJson(400, false, null, {
              code: "MODEL_CALL_AUDIT_INVALID",
              message: "模型调用审计查询参数无效。",
            });
            return true;
          }
          const { limit, ...filter } = query;
          return ok({
            items: audit.list({ limit, ...filter }).map(modelCallAuditItem),
            count: audit.count(filter),
          });
        }
        case "/companion/threads": return ok(store.threads({ ...page, q }));
        case "/companion/messages": return ok(store.messages(id(sp.get("thread")), page));
        case "/companion/message": return ok(store.getMessage(id(sp.get("id"))));
        case "/companion/records": return ok(store.records({
          ...page, q, kind: sp.has("kind") ? kind(sp.get("kind")) : undefined, openOnly: sp.get("openOnly") === "1",
        }));
        case "/companion/history": return ok(store.history(id(sp.get("id"))));
        case "/companion/export": return ok(store.exportArchive());
        default: return false;
      }
    }
    if (method !== "POST") return false;
    // 32,000 control characters can expand to ~192 KiB once JSON-escaped; keep the
    // documented 32,000-unit origin limit reachable without a spurious 413.
    const parsed = await ctx.readJsonBodyOrReply(256 * 1024);
    if (!parsed) return true;
    const b = parsed.body;
    home.assertIdle();
    switch (subpath) {
      case "/companion/ask": {
        const abort = new AbortController();
        const close = () => abort.abort();
        res.once?.("close", close);
        try {
          if (res.destroyed) return true;
          const turn = await home.ask({
            requestId: id(b.requestId), includeLocalHistory: b.includeLocalHistory === true, text: typeof b.text === "string" ? b.text : "",
            threadId: b.threadId == null ? undefined : id(b.threadId),
            previousId: b.previousId == null ? undefined : id(b.previousId),
            originId: b.originId == null ? undefined : id(b.originId),
          }, abort.signal);
          return ok(turn);
        } finally { res.off?.("close", close); }
      }
      case "/companion/preferences": {
        if (typeof b.modelRef !== "string" || typeof b.quiet !== "boolean" || typeof b.allowContext !== "boolean") {
          throw new CompanionError("INVALID", "请检查模型与上下文选项。");
        }
        return ok(store.configure({ modelRef: b.modelRef, quiet: b.quiet, allowContext: b.allowContext }));
      }
      case "/companion/save": {
        if (b.validUntil !== undefined && b.validUntil !== null && typeof b.validUntil !== "string") {
          throw new CompanionError("INVALID", "保留期限无效。");
        }
        const item: CompanionRecordInput = {
          id: b.id == null ? undefined : id(b.id),
          messageId: b.messageId == null ? undefined : id(b.messageId),
          kind: kind(b.kind), text: typeof b.text === "string" ? b.text : "",
          dueAt: b.dueAt === null || typeof b.dueAt === "string" ? b.dueAt : undefined,
          validUntil: b.validUntil === null || typeof b.validUntil === "string" ? b.validUntil : undefined,
          done: typeof b.done === "boolean" ? b.done : undefined,
          version: typeof b.version === "number" ? b.version : undefined,
        };
        return ok(store.saveRecord(item));
      }
      case "/companion/proposal": {
        // Owner-auth page decision for an ordinary pending proposal. The body may only name the
        // stored assistant message and save/dismiss; text/kind/dueAt always come from the store.
        return ok(decideDesktopProposal(store, parseDesktopProposalRequest(b)));
      }
      case "/companion/forget": {
        const forget = deps.companionForgetService;
        // Legacy/disabled V2: keep the historical boolean response and direct store deletion.
        if (!forget) return ok(store.deleteRecord(id(b.id)));
        // Enabled V2: the propagation service is the only path; never fall through to the legacy
        // hard delete. Strict allowlist: only `id` and optional `note`; forged authority fields,
        // unknown keys or wrong note types are rejected before the service (or any store) runs.
        for (const key of Object.keys(b)) {
          if (!FORGET_BODY_KEYS.has(key)) {
            ctx.sendJson(400, false, null, { code: "FORGET_INVALID", message: forgetMessage("FORGET_INVALID") });
            return true;
          }
        }
        if (b.note !== undefined && typeof b.note !== "string") {
          ctx.sendJson(400, false, null, { code: "FORGET_INVALID", message: forgetMessage("FORGET_INVALID") });
          return true;
        }
        let result: ReturnType<typeof forget.forgetRecord>;
        try {
          result = forget.forgetRecord(b.id, b.note === undefined ? {} : { note: b.note });
        } catch {
          ctx.sendJson(500, false, null, {
            code: FORGET_UNKNOWN_CODE, message: forgetMessage(FORGET_UNKNOWN_CODE),
          });
          return true;
        }
        if (result.ok) {
          const report = safeForgetReport(result.data);
          if (report && report.deleted === true) return ok(report);
          // Never report success without a real deletion, even if a faulty service said ok.
          ctx.sendJson(409, false, report, {
            code: "FORGET_RECORD_DELETE_FAILED", message: forgetMessage("FORGET_RECORD_DELETE_FAILED"),
          });
          return true;
        }
        const code = forgetCode(result.code);
        const detail = (result.detail ?? {}) as { readonly report?: unknown };
        const report = safeForgetReport(detail.report);
        ctx.sendJson(forgetStatus(code, report?.partial === true), false, report, {
          code, message: forgetMessage(code),
        });
        return true;
      }
      case "/companion/delete-thread": return ok(store.deleteThread(id(b.id)));
      default: return false;
    }
  } catch (err) {
    if (res.destroyed) return true;
    if (err instanceof CompanionAttemptRuntimeError) {
      ctx.sendJson(companionAttemptHttpStatus(err.code), false, null, { code: err.code, message: err.message });
      return true;
    }
    if (err instanceof CompanionError) {
      const status = err.code === "NOT_FOUND" ? 404 : err.code === "CONFLICT" ? 409 : 400;
      ctx.sendJson(status, false, null, { code: err.code, message: err.message });
    } else {
      ctx.sendJson(500, false, null, { code: "COMPANION_ERROR", message: "此次操作未完成，请检查模型或本地档案后重试。" });
    }
    return true;
  }
}
