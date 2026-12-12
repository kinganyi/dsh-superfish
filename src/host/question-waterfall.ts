/**
 * DSH 0.3.0-alpha.1 Tiered Question Interception & Steering Router (`src/host/question-waterfall.ts`).
 *
 * Matches exact DSH `UserQuestionService` contract (`packages/interaction/user-questions/src/index.ts`):
 *  - Listens on `user-questions/request` with `{ prepend: true, global: true }`.
 *  - Hard Security Carve-out: `intent.kind === 'approval'` or `'plan-review'` ALWAYS passes directly to `next()`.
 *  - Execution BOT Interception:
 *      When an execution session inside a project stream (with an assigned Team Leader BOT and
 *      `leaderQuestionIntercept === true`) calls `ask_user_question`:
 *      1. Creates an `sf_question_tickets` row (`routed_to_leader`) & posts to Project Steering Group.
 *      2. Physically suspends the execution BOT's tool Promise (zero further execution until answered!).
 *      3. Notifies the Team Leader BOT (if live via `ctx.agents`).
 *      4. Team Leader either answers directly via `answerTicket(...)` (resolving Promise immediately with
 *         zero human interruption) OR escalates via `escalateTicket(..., target: "human")` so it pins as
 *         a blocking Human Required card inside the Project Steering Group!
 *  - Also supports DSH `timed` continued-question settlement via `ctx.userQuestions.answer(agent, callId, answer)`.
 */
import type { EngineForRuntime } from "../domain/engine.ts";
import type { QuestionAnswerItem, QuestionItemSpec } from "../domain/projects.ts";
import { safeService, type HostContextLike } from "./host-ctx.ts";

export interface DshQuestionItemLike {
  readonly id: string;
  readonly question: string;
  readonly header?: string;
  readonly options?: ReadonlyArray<{ readonly label: string; readonly description?: string }>;
  readonly multiSelect?: boolean;
  readonly intent?: { readonly kind?: string };
}

export interface DshAgentLike {
  readonly id?: string;
  readonly session?: { readonly id?: string; readonly header?: { readonly origin?: string } };
  steer?(message: unknown): void;
}

export interface UserQuestionRequestLike {
  readonly questions?: readonly DshQuestionItemLike[];
  readonly agent?: DshAgentLike;
  readonly signal?: AbortSignal;
  readonly wait?: { readonly callId?: string; readonly timed?: boolean };
  // Legacy test shim fields
  readonly question?: string;
  readonly prompt?: string;
  readonly sessionId?: string;
}

export interface AskUserQuestionAnswerPayload {
  readonly answers: readonly QuestionAnswerItem[];
}

interface AgentsRegistryLike {
  get?(id: string): DshAgentLike | undefined;
  values?(): Iterable<DshAgentLike>;
}

interface UserQuestionsServiceLike {
  answer?(agent: DshAgentLike, callId: string, answer: AskUserQuestionAnswerPayload): boolean;
}

interface PendingSuspension {
  readonly ticketId: string;
  readonly agent?: DshAgentLike;
  readonly callId?: string;
  readonly resolve: (value: AskUserQuestionAnswerPayload) => void;
  readonly reject: (reason: unknown) => void;
  readonly cleanup: () => void;
}

function normalizeAnswers(
  questions: readonly QuestionItemSpec[],
  provided: readonly QuestionAnswerItem[],
): readonly QuestionAnswerItem[] {
  const byId = new Map(provided.map((a) => [a.id, a]));
  return questions.map((q) => {
    const found = byId.get(q.id);
    if (found) {
      return {
        id: q.id,
        selected: [...found.selected],
        ...(found.custom !== undefined ? { custom: found.custom } : {}),
      };
    }
    const fallback = provided[0];
    return {
      id: q.id,
      selected: fallback ? [...fallback.selected] : [],
      ...(fallback?.custom !== undefined ? { custom: fallback.custom } : { custom: "已确认继续" }),
    };
  });
}

export class QuestionRouterController {
  private readonly engine: EngineForRuntime;
  private readonly ctx: HostContextLike;
  private readonly pending = new Map<string, PendingSuspension>();
  private disposeListener: (() => void) | null = null;

  constructor(deps: { readonly ctx: HostContextLike; readonly engine: EngineForRuntime }) {
    this.ctx = deps.ctx;
    this.engine = deps.engine;
  }

  attach(): () => void {
    if (typeof this.ctx.on !== "function") return () => {};

    this.disposeListener = this.ctx.on(
      "user-questions/request",
      async (request: unknown, next: unknown) => {
        const proceed = typeof next === "function" ? (next as () => Promise<unknown>) : async () => undefined;
        try {
          const req = (request && typeof request === "object" ? request : {}) as UserQuestionRequestLike;
          const dshQuestions = Array.isArray(req.questions) ? req.questions : null;

          // Hard Security Carve-out: system/CUA approvals & plan reviews ALWAYS go straight to human!
          if (
            dshQuestions
            && dshQuestions.some((q) => q.intent?.kind === "approval" || q.intent?.kind === "plan-review")
          ) {
            return await proceed();
          }

          // ── Path A: Tiered Team Leader Interception for Subordinate Execution BOTs ──
          const hostSessionId = req.agent?.session?.id ?? req.agent?.id ?? req.sessionId ?? "";
          if (dshQuestions && dshQuestions.length > 0 && hostSessionId) {
            const routed = this.tryRouteToStreamLeader(req, hostSessionId, dshQuestions);
            if (routed) {
              return await routed;
            }
          }

          // ── Path B: Optional Explicit Preference Memory Auto-Answer (opt-in setting) ──
          const setting = this.engine.getSetting("auto_answer_questions");
          if (!setting.ok || setting.data?.enabled !== true) {
            return await proceed();
          }
          const qText = (
            dshQuestions && dshQuestions.length > 0
              ? dshQuestions.map((q) => q.question).join(" ")
              : (req.question ?? req.prompt ?? "")
          ).trim();
          if (!qText || qText.length < 4) return await proceed();

          const search = this.engine.searchFederated({
            query: qText,
            caller: "ai",
            includeCorpus: false,
            limit: 3,
          });
          if (!search.ok || search.data.hits.length === 0) return await proceed();

          const ruleHit = search.data.hits.find(
            (h) =>
              h.source === "memory"
              && (h.scopeLabel.includes("· 偏好")
                || h.scopeLabel.includes("· 规则")
                || h.scopeLabel.includes("· preference")
                || h.scopeLabel.includes("· rule")),
          );
          if (!ruleHit) return await proceed();

          const textAnswer = `${ruleHit.title}：${ruleHit.snippet}`;
          if (dshQuestions && dshQuestions.length > 0) {
            return {
              answers: dshQuestions.map((q) => ({ id: q.id, selected: [], custom: textAnswer })),
            } satisfies AskUserQuestionAnswerPayload;
          }
          return {
            answeredBy: "superfish:memory-rule",
            memoryId: ruleHit.id,
            answer: textAnswer,
          };
        } catch (err) {
          // If this was an intentional abort on an intercepted ticket, propagate it rather than double-asking
          if (err && typeof err === "object" && (err as { code?: string }).code === "ASK_ABORTED") {
            throw err;
          }
          return await proceed();
        }
      },
      { prepend: true, global: true } as Record<string, unknown>,
    );

    return () => this.dispose();
  }

  private tryRouteToStreamLeader(
    req: UserQuestionRequestLike,
    hostSessionId: string,
    dshQuestions: readonly DshQuestionItemLike[],
  ): Promise<AskUserQuestionAnswerPayload> | null {
    const sessRes = this.engine.getSessionByHostId("dsh", hostSessionId);
    if (!sessRes.ok || !sessRes.data || !sessRes.data.projectId || !sessRes.data.streamId) {
      return null;
    }
    const sess = sessRes.data;
    const projectLookup = sess.projectKey ?? sess.projectId;
    if (!projectLookup) return null;
    const projRes = this.engine.getProjectDetail(projectLookup);
    if (!projRes.ok) return null;
    const detail = projRes.data;
    if (!detail.project.leaderQuestionIntercept) return null;

    const stream = detail.streams.find((s) => s.streamId === sess.streamId);
    if (!stream || !stream.leaderBotId) return null;

    // Never intercept if the asking session ITSELF is the Team Leader BOT or PM BOT!
    if (
      sess.botId === stream.leaderBotId
      || (stream.leaderSessionUid && sess.sessionUid === stream.leaderSessionUid)
      || (detail.project.defaultBotId && sess.botId === detail.project.defaultBotId)
    ) {
      return null;
    }

    const specs: QuestionItemSpec[] = dshQuestions.map((q) => ({
      id: q.id,
      question: q.question,
      ...(q.header ? { header: q.header } : {}),
      ...(q.options ? { options: q.options } : {}),
      ...(q.multiSelect !== undefined ? { multiSelect: q.multiSelect } : {}),
    }));

    const ticketRes = this.engine.createQuestionTicket({
      projectId: detail.project.projectId,
      streamId: stream.streamId,
      sourceSessionUid: sess.sessionUid,
      sourceHostSessionId: hostSessionId,
      sourceBotId: sess.botId,
      leaderBotId: stream.leaderBotId,
      leaderSessionUid: stream.leaderSessionUid,
      dshCallId: req.wait?.callId ?? null,
      questions: specs,
      status: "routed_to_leader",
    });
    if (!ticketRes.ok) return null;

    const ticket = ticketRes.data;
    this.notifyLeaderIfLive(ticket.ticketId, stream.leaderSessionUid, stream.leaderBotName ?? "团队负责人", specs);

    return new Promise<AskUserQuestionAnswerPayload>((resolve, reject) => {
      const onAbort = (): void => {
        this.pending.delete(ticket.ticketId);
        this.engine.resolveQuestionTicket({
          ticketId: ticket.ticketId,
          status: "aborted",
        });
        const err = new Error("Execution BOT question was aborted before settlement") as Error & { code?: string };
        err.code = "ASK_ABORTED";
        reject(err);
      };

      if (req.signal?.aborted) {
        onAbort();
        return;
      }
      req.signal?.addEventListener("abort", onAbort, { once: true });

      this.pending.set(ticket.ticketId, {
        ticketId: ticket.ticketId,
        agent: req.agent,
        callId: req.wait?.callId,
        resolve,
        reject,
        cleanup: () => {
          req.signal?.removeEventListener("abort", onAbort);
        },
      });
    });
  }

  private notifyLeaderIfLive(
    ticketId: string,
    leaderSessionUid: string | null,
    leaderName: string,
    questions: readonly QuestionItemSpec[],
  ): void {
    try {
      const agents = safeService<AgentsRegistryLike>(this.ctx, "agents");
      if (!agents || typeof agents.values !== "function") return;
      const summary = questions.map((q) => `- [${q.id}] ${q.question}`).join("\n");
      for (const agent of agents.values()) {
        if (!leaderSessionUid || agent.session?.id === leaderSessionUid) {
          if (typeof agent.steer === "function") {
            agent.steer({
              role: "user",
              content: [
                {
                  type: "text",
                  text: `[SuperFish 提问路由 · ${leaderName}] 下级执行会话发来提问（单号 ${ticketId}），执行已暂停等待答复：\n${summary}\n若您可直接裁决，请调用 superfish_answer_question；若需人类拍板，请调用 superfish_escalate_question(target="human")。`,
                },
              ],
            });
            break;
          }
        }
      }
    } catch {
      // Fail-open: ticket is already persisted in DB & Steering Group sidebar even if live steer isn't available
    }
  }

  /**
   * Resolves a pending question ticket (called by Team Leader BOT, PM BOT, or Human in Steering Group).
   * Immediately unblocks the suspended execution BOT Promise!
   */
  answerTicket(params: {
    readonly ticketId: string;
    readonly answers: readonly QuestionAnswerItem[];
    readonly actorKind: "human" | "bot" | "worker" | "panel";
    readonly actorId: string;
  }): { readonly ok: true; readonly unblockedLive: boolean } | { readonly ok: false; readonly code: string; readonly message: string } {
    const existing = this.engine.getQuestionTicket(params.ticketId);
    if (!existing.ok) return { ok: false, code: existing.code, message: existing.message };

    const normalized = normalizeAnswers(existing.data.questions, params.answers);
    const resolved = this.engine.resolveQuestionTicket({
      ticketId: params.ticketId,
      status: "answered",
      answers: normalized,
      handledByKind: params.actorKind,
      handledById: params.actorId,
    });
    if (!resolved.ok) return { ok: false, code: resolved.code, message: resolved.message };

    const payload: AskUserQuestionAnswerPayload = { answers: normalized };
    const susp = this.pending.get(params.ticketId);
    if (susp) {
      this.pending.delete(params.ticketId);
      susp.cleanup();
      susp.resolve(payload);
      return { ok: true, unblockedLive: true };
    }

    // Fallback for DSH `timed` continued questions if foreground wait already elapsed
    if (existing.data.dshCallId && existing.data.sourceHostSessionId) {
      try {
        const uq = safeService<UserQuestionsServiceLike>(this.ctx, "userQuestions");
        const agents = safeService<AgentsRegistryLike>(this.ctx, "agents");
        if (uq?.answer && agents?.values) {
          for (const ag of agents.values()) {
            if (ag.session?.id === existing.data.sourceHostSessionId) {
              const accepted = uq.answer(ag, existing.data.dshCallId, payload);
              return { ok: true, unblockedLive: accepted };
            }
          }
        }
      } catch {
        // Ignore if session already closed
      }
    }

    return { ok: true, unblockedLive: false };
  }

  getPendingCount(): number {
    return this.pending.size;
  }

  dispose(): void {
    if (this.disposeListener) {
      try { this.disposeListener(); } catch { /* ignore */ }
      this.disposeListener = null;
    }
    for (const [id, susp] of this.pending.entries()) {
      susp.cleanup();
      const err = new Error("SuperFish unloaded while question was pending") as Error & { code?: string };
      err.code = "ASK_ABORTED";
      susp.reject(err);
      this.pending.delete(id);
    }
  }
}

export function installQuestionWaterfall(deps: {
  readonly ctx: HostContextLike;
  readonly engine: EngineForRuntime;
}): QuestionRouterController {
  const controller = new QuestionRouterController(deps);
  controller.attach();
  return controller;
}
