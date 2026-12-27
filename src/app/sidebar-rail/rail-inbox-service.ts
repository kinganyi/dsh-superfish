/** 「等我处理」收件箱：待答提问 + 待批高风险审批，原地回答走正式 resolveQuestionTicket 回传链。 */
import type { SuperfishEngine } from "../../domain/engine.ts";
import { validateAndNormalizeAnswers } from "../../domain/projects.ts";
import type { QuestionTicketView } from "../../domain/projects.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import type { RailAnswerQuestionInput, RailAnswerQuestionResult, RailDecideApprovalInput, RailDecideApprovalResult, RailInboxItem, RailInboxQuery, RailInboxResult } from "../../shared/sidebar-rail-contract.ts";
import { RailServiceError, requireRailSession, trimmed } from "./rail-common.ts";

export type RailInboxEnginePort = Pick<SuperfishEngine,
  "listQuestionTickets" | "getQuestionTicket" | "resolveQuestionTicket" | "decideHighRiskApproval" | "getEvolutionInbox">;

export interface RailQuestionRouterPort {
  answerTicket(params: {
    readonly ticketId: string;
    readonly answers: readonly { id: string; selected: readonly string[]; custom?: string }[];
    readonly actorKind: "human";
    readonly actorId: string;
    readonly recordedBy?: string;
    readonly onBehalfOf?: string | null;
    readonly delegationRef?: string | null;
    readonly attribution?: Record<string, unknown>;
  }): { readonly ok: true; readonly unblockedLive: boolean } | { readonly ok: false; readonly code: string; readonly message: string };
}

export interface RailInboxServiceDeps {
  readonly db: SqlDatabase;
  readonly engine: RailInboxEnginePort;
  readonly questionRouter?: RailQuestionRouterPort;
}

const OPEN_STATUSES = new Set(["routed_to_leader", "escalated_to_pm", "awaiting_human"]);

const HUMAN_ATTR = (actorId: string) => ({
  actorKind: "human" as const, actorId, onBehalfOf: "human:owner", recordedBy: "panel:http", delegationRef: "human_gate:owner_panel",
});

export class RailInboxService {
  private readonly db: SqlDatabase;
  private readonly engine: RailInboxEnginePort;
  private readonly questionRouter?: RailQuestionRouterPort;

  constructor(deps: RailInboxServiceDeps) {
    this.db = deps.db;
    this.engine = deps.engine;
    this.questionRouter = deps.questionRouter;
  }

  listInbox(input: RailInboxQuery): RailInboxResult {
    const session = requireRailSession(this.db, input.sessionUid);
    const scope = input.scope ?? "session";
    const notes: string[] = [];
    const items: RailInboxItem[] = [];
    let tickets: readonly QuestionTicketView[] = [];
    if (session.projectId) {
      const res = this.engine.listQuestionTickets({ projectId: session.projectId, limit: 200 });
      if (res.ok) tickets = res.data;
      else notes.push("待答提问列表暂时读不到，请稍后刷新。");
    }
    const visible = tickets.filter((t) => OPEN_STATUSES.has(t.status)
      && (scope === "project" || t.sourceSessionUid === session.sessionUid || t.leaderSessionUid === session.sessionUid));
    for (const t of visible) {
      items.push({
        kind: "question", id: `question:${t.ticketId}`, ticketId: t.ticketId, title: t.questions[0]?.question ?? "伙伴提问",
        status: t.status, questions: t.questions, sourceSessionUid: t.sourceSessionUid,
        sourceHostSessionId: t.sourceHostSessionId, sourceBotId: t.sourceBotId, sourceBotName: t.sourceBotName,
        leaderContext: t.leaderContext, recommendation: t.recommendation, createdAt: t.createdAt, resolvedAt: t.resolvedAt,
      });
    }
    if (session.projectId) {
      const evo = this.engine.getEvolutionInbox();
      if (evo.ok) {
        const pendingProjects = new Map<string, string | null>();
        for (const r of this.db.prepare("SELECT approval_id, project_id FROM sf_approvals WHERE status = 'pending'").all()) {
          pendingProjects.set(String(r.approval_id), r.project_id === null ? null : String(r.project_id));
        }
        for (const a of evo.data.highRiskApprovals) {
          if (pendingProjects.get(a.approvalId) !== session.projectId) continue;
          items.push({
            kind: "approval", id: `approval:${a.approvalId}`, approvalId: a.approvalId, subjectKind: a.subjectKind,
            subjectId: a.subjectId, title: a.headline, note: a.note, requestedBy: a.requestedBy, requestedAt: a.requestedAt,
          });
        }
      } else notes.push("待批审批列表暂时读不到，请稍后刷新。");
    }
    return { items, pendingCount: items.length, notes };
  }

  async answerQuestion(input: RailAnswerQuestionInput): Promise<RailAnswerQuestionResult> {
    const ticket = this.engine.getQuestionTicket(input.ticketId);
    if (!ticket.ok) throw new RailServiceError("RAIL_TICKET_NOT_FOUND", "找不到该提问单。", 404);
    const view = ticket.data;
    if (!OPEN_STATUSES.has(view.status)) throw new RailServiceError("RAIL_TICKET_CLOSED", "该提问单已关闭，不能重复回答。", 409);
    const answers = (input.answers ?? []).map((a) => ({ id: a.id, selected: [...a.selected], ...(a.custom ? { custom: a.custom } : {}) }));
    const validated = validateAndNormalizeAnswers(view.questions, answers);
    if (!validated.ok) throw new RailServiceError("RAIL_ANSWERS_INVALID", validated.message, 400);
    const attr = HUMAN_ATTR("owner");
    if (this.questionRouter) {
      const out = this.questionRouter.answerTicket({
        ticketId: input.ticketId, answers: validated.answers, actorKind: "human", actorId: "owner",
        recordedBy: "panel:http", onBehalfOf: "human:owner", delegationRef: "human_gate:owner_panel", attribution: attr,
      });
      if (!out.ok) throw new RailServiceError(out.code, out.message, out.code.includes("HUMAN_GATE") ? 403 : 400);
      return { ticketId: input.ticketId, status: "answered", unblockedLive: out.unblockedLive };
    }
    const res = this.engine.resolveQuestionTicket({
      ticketId: input.ticketId, status: "answered", answers: validated.answers,
      handledByKind: "human", handledById: "owner", attribution: attr,
    });
    if (!res.ok) throw new RailServiceError(res.code, res.message, res.code === "TICKET_NOT_OPEN" ? 409 : 400);
    return { ticketId: input.ticketId, status: "answered", unblockedLive: false };
  }

  async decideApproval(input: RailDecideApprovalInput): Promise<RailDecideApprovalResult> {
    if (input.decision !== "approved" && input.decision !== "rejected") {
      throw new RailServiceError("RAIL_DECISION_INVALID", "审批结论只能是 approved 或 rejected。", 400);
    }
    if (input.scope === "session") {
      throw new RailServiceError("RAIL_SESSION_SCOPE_UNSUPPORTED", "暂不支持会话级免批，请批准本单", 400);
    }
    const scope = "once" as const;
    const scopeNote = "范围：仅此一次（不形成长期允许）";
    const userNote = trimmed(input.note);
    const note = userNote ? `${userNote}；${scopeNote}` : scopeNote;
    const res = this.engine.decideHighRiskApproval({
      approvalId: input.approvalId, decision: input.decision, actorId: "owner", note,
      actorKind: "human", humanApprovalVerified: true, attribution: HUMAN_ATTR("owner"),
    });
    if (!res.ok) throw new RailServiceError(res.code, res.message, res.code === "APPROVAL_NOT_FOUND" ? 404 : 400);
    return { approvalId: input.approvalId, decision: input.decision, scope };
  }
}
