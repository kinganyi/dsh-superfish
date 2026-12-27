/** SidebarRailService 门面：上下文卡、已挂职能挂卸、成果列表与「家底」回执聚合。 */
import type { CallAttributionOptions, SuperfishEngine } from "../../domain/engine.ts";
import type { DomainResult } from "../../domain/types.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { N1OutcomeStore } from "../../storage/n1-outcome-store.ts";
import type { RailContextDto, RailContextReceipt, RailContextReceiptItem, RailFunctionListResult, RailFunctionOption, RailMountedFunction, RailMountedFunctionsResult, RailOutcomeFilter, RailOutcomeItem, RailOutcomeListResult } from "../../shared/sidebar-rail-contract.ts";
import { RAIL_LIMITS } from "../../shared/sidebar-rail-contract.ts";
import type { LibraryService } from "../library-service.ts";
import { RailInboxService, type RailQuestionRouterPort } from "./rail-inbox-service.ts";
import { RailMaterialsService } from "./rail-materials-service.ts";
import { SessionNotesService } from "./session-notes-service.ts";
import { RailServiceError, loadRailMembership, nowIso, requireRailSession, type RailPromptPort } from "./rail-common.ts";

export type RailSidebarEnginePort = Pick<SuperfishEngine,
  "getBotDetail" | "listFunctions" | "mountBotFunction" | "unmountBotFunction" | "listBotSharedMemories"
  | "listQuestionTickets" | "getQuestionTicket" | "resolveQuestionTicket" | "decideHighRiskApproval" | "getEvolutionInbox">;

export interface SidebarRailServiceDeps {
  readonly db: SqlDatabase;
  readonly engine: RailSidebarEnginePort;
  readonly library?: LibraryService;
  readonly steeringDispatcher?: RailPromptPort;
  readonly questionRouter?: RailQuestionRouterPort;
}

function errStatus(code: string): number {
  if (code.includes("NOT_FOUND")) return 404;
  if (code.includes("CONFLICT") || code.includes("EXISTS")) return 409;
  return 400;
}

export class SidebarRailService {
  readonly notes: SessionNotesService;
  readonly materials: RailMaterialsService;
  readonly inbox: RailInboxService;
  private readonly db: SqlDatabase;
  private readonly engine: RailSidebarEnginePort;

  constructor(deps: SidebarRailServiceDeps) {
    this.db = deps.db;
    this.engine = deps.engine;
    const shared = { db: deps.db, library: deps.library, steeringDispatcher: deps.steeringDispatcher };
    this.notes = new SessionNotesService(shared);
    this.materials = new RailMaterialsService(shared);
    this.inbox = new RailInboxService({ db: deps.db, engine: deps.engine, questionRouter: deps.questionRouter });
  }

  private attr(actorId: string): CallAttributionOptions {
    return {
      actorKind: "human", humanApprovalVerified: true,
      attribution: { actorKind: "human", actorId, onBehalfOf: "human:owner", recordedBy: "panel:http", delegationRef: "human_gate:owner_panel" },
    };
  }

  private mountedFor(botId: string | null): RailMountedFunction[] {
    if (!botId) return [];
    try {
      const res = this.engine.getBotDetail(botId);
      if (!res.ok) return [];
      return res.data.mountedFunctions.map((f) => ({ functionId: f.functionId, title: f.name, version: f.revision, enabled: f.status === "published" }));
    } catch { return []; }
  }

  getContext(sessionUid: string): RailContextDto {
    const s = requireRailSession(this.db, sessionUid);
    const m = s.projectId ? loadRailMembership(this.db, s.sessionUid, s.projectId) : null;
    const role = m ? m.role : null;
    const roleLabel = role === "pm" ? "项目经理" : role === "leader" ? "工作线负责人" : role === "worker" ? "执行成员" : "未分岗位";
    let pendingCount = 0;
    try { pendingCount = this.inbox.listInbox({ sessionUid: s.sessionUid, scope: "session" }).pendingCount; } catch { /* badge stays 0 */ }
    return {
      sessionUid: s.sessionUid, hostSessionId: s.hostSessionId, sessionTitle: s.sessionTitle,
      projectId: s.projectId, projectName: s.projectName, botId: s.botId, botName: s.botName, role, roleLabel,
      streamId: m?.streamId ?? s.streamId, executorLabel: m?.runtimeNodeName ?? "本机执行",
      mountedFunctions: this.mountedFor(s.botId), pendingCount,
    };
  }

  listAvailableFunctions(): RailFunctionListResult {
    const res = this.engine.listFunctions({ status: "published" });
    if (!res.ok) throw new RailServiceError(res.code, res.message, errStatus(res.code));
    const items: RailFunctionOption[] = res.data.map((f) => ({
      functionId: f.functionId, title: f.name, summary: f.summary, level: f.level, revision: f.revision,
    }));
    return { items };
  }

  async mountFunction(input: { sessionUid: string; functionId: string; note?: string }, actorId = "owner"): Promise<RailMountedFunctionsResult> {
    const out = await this.mountFunctionResult(input, actorId);
    if (!out.ok) throw new RailServiceError(out.code, out.message, errStatus(out.code));
    return out.data;
  }

  /** DomainResult form for the route: lets the route use respondDomain's standard post-commit effect flush. */
  async mountFunctionResult(input: { sessionUid: string; functionId: string; note?: string }, actorId = "owner"): Promise<DomainResult<RailMountedFunctionsResult>> {
    const s = requireRailSession(this.db, input.sessionUid);
    if (!s.botId) throw new RailServiceError("RAIL_BOT_MISSING", "该会话没有绑定伙伴。", 400);
    const res = this.engine.mountBotFunction(s.botId, input.functionId, input.note ?? "", actorId, this.attr(actorId));
    if (!res.ok) return res;
    return { ok: true, data: { mountedFunctions: this.mountedFor(s.botId) }, effects: res.effects };
  }

  async unmountFunction(input: { sessionUid: string; functionId: string }, actorId = "owner"): Promise<RailMountedFunctionsResult> {
    const out = await this.unmountFunctionResult(input, actorId);
    if (!out.ok) throw new RailServiceError(out.code, out.message, errStatus(out.code));
    return out.data;
  }

  async unmountFunctionResult(input: { sessionUid: string; functionId: string }, actorId = "owner"): Promise<DomainResult<RailMountedFunctionsResult>> {
    const s = requireRailSession(this.db, input.sessionUid);
    if (!s.botId) throw new RailServiceError("RAIL_BOT_MISSING", "该会话没有绑定伙伴。", 400);
    const res = this.engine.unmountBotFunction(s.botId, input.functionId, actorId, this.attr(actorId));
    if (!res.ok) return res;
    return { ok: true, data: { mountedFunctions: this.mountedFor(s.botId) }, effects: res.effects };
  }

  listOutcomes(input: { sessionUid: string; filter?: RailOutcomeFilter }): RailOutcomeListResult {
    const s = requireRailSession(this.db, input.sessionUid);
    const filter = input.filter ?? "review";
    if (filter !== "review" && filter !== "active" && filter !== "done") throw new RailServiceError("RAIL_OUTCOME_FILTER_INVALID", "成果筛选无效。", 400);
    if (!s.projectId) return { items: [], total: 0, filter };
    const all = new N1OutcomeStore(this.db).outcomes({ pid: s.projectId });
    const picked = all.filter((o) => filter === "review" ? o.status === "review" : filter === "done" ? o.status === "done" : (o.status === "pending" || o.status === "running" || o.status === "blocked"));
    const items: RailOutcomeItem[] = picked.slice(0, RAIL_LIMITS.outcomeLimit).map((o) => ({
      outcomeId: o.id, name: o.name, status: o.status, updatedAt: o.updatedAt,
      versions: o.versions.map((v) => ({ deliveryId: v.id, versionLabel: v.versionLabel, title: v.title, kind: v.kind, uri: v.uri, summary: v.summary, createdAt: v.createdAt, previewKind: v.kind })),
    }));
    return { items, total: picked.length, filter };
  }

  getContextReceipt(sessionUid: string): RailContextReceipt {
    const ctx = this.getContext(sessionUid);
    const itemList: RailContextReceiptItem[] = [];
    for (const f of ctx.mountedFunctions) itemList.push({ kind: "function", id: f.functionId, title: f.title, detail: `版本 ${f.version ?? ""} · ${f.enabled ? "已启用" : "未启用"}` });
    for (const n of this.notes.listSharedNotesForBot(ctx.sessionUid)) {
      itemList.push({ kind: "shared_note", id: n.noteId, title: n.title, detail: n.body.slice(0, 160) });
    }
    let count = 0;
    let titles: string[] = [];
    if (ctx.botId) {
      try {
        const res = this.engine.listBotSharedMemories(ctx.botId, 200);
        if (res.ok) { count = res.data.length; titles = res.data.slice(0, 5).map((m) => m.title); }
      } catch { /* stay empty */ }
    }
    if (ctx.botId) itemList.push({ kind: "memory", id: ctx.botId, title: `伙伴长期记忆 ${count} 条`, detail: titles.join("、") });
    const note = "当前配置下的来源构成，不是上一轮实际注入的快照；逐轮快照账本待集成窗口接入。";
    return { basis: "current_configured_sources", note, generatedAt: nowIso(), items: itemList, memorySummary: { count, titles } };
  }
}
