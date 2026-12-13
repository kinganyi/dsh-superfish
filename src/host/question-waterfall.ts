/**
 * DSH 0.3.0-alpha.1 Tiered Question Interception & Steering Router (`src/host/question-waterfall.ts`).
 *
 * Matches exact DSH 0.3.0-alpha.1 `UserQuestionService` & `AgentRegistry` contracts:
 *  - Listens on `user-questions/request` with `{ prepend: true, global: true }`.
 *  - Hard Security Carve-out: `intent.kind === 'approval'` or `'plan-review'` ALWAYS passes directly to `next()`.
 *  - Precise Leader Routing: resolves `leaderSessionUid` -> `leaderHostSessionId` via
 *    `engine.getHostSessionIdByUid`, looks up via `ctx.agents.get(leaderHostSessionId)` / `ctx.agents.list()`,
 *    and NEVER steers an unrelated online session when leader is missing or offline.
 *  - Valid DSH `UserMessage`: every `agent.steer(...)` payload includes a unique `id: "msg_sf_..."`,
 *    `role: "user"`, `source: { kind: "user" }`, and `content: [{ type: "text", text }]`.
 *  - Zero Pending Memory Leaks:
 *      1. Subscribes to `agent/disposed` and `session/disposed` to abort & clean up matching pending tickets.
 *      2. Enforces configurable `pendingTimeoutMs` (default 30 min, `.unref?.()`) that escalates
 *         to `awaiting_human` (or marks `timed_out`) and releases memory references.
 */
import { randomUUID } from "node:crypto";
import type { EngineForRuntime } from "../domain/engine.ts";
import type { AttributionEnvelope } from "../domain/executors-policy.ts";
import {
  validateAndNormalizeAnswers,
  type QuestionAnswerItem,
  type QuestionItemSpec,
} from "../domain/projects.ts";
import { safeService, type HostContextLike } from "./host-ctx.ts";

export const DEFAULT_PENDING_QUESTION_TIMEOUT_MS = 30 * 60 * 1000;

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
  readonly sessionId?: string;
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
  list?(): readonly DshAgentLike[];
  /** @deprecated Legacy test mock fallback only; real DSH 0.3.0 uses `get()` / `list()`. */
  values?(): Iterable<DshAgentLike>;
}

interface UserQuestionsServiceLike {
  answer?(agent: DshAgentLike, callId: string, answer: AskUserQuestionAnswerPayload): boolean;
}

interface PendingSuspension {
  readonly ticketId: string;
  readonly sourceHostSessionId: string;
  readonly agent?: DshAgentLike;
  readonly callId?: string;
  readonly resolve: (value: AskUserQuestionAnswerPayload) => void;
  readonly reject: (reason: unknown) => void;
  readonly cleanup: () => void;
}

function findExactAgentByHostId(
  agents: AgentsRegistryLike | null,
  hostSessionId: string,
): DshAgentLike | undefined {
  if (!agents || !hostSessionId) return undefined;
  if (typeof agents.get === "function") {
    const direct = agents.get(hostSessionId);
    if (direct) return direct;
  }
  const iterable: Iterable<DshAgentLike> =
    typeof agents.list === "function"
      ? agents.list()
      : typeof agents.values === "function"
        ? agents.values()
        : [];
  for (const ag of iterable) {
    if (ag.id === hostSessionId || ag.session?.id === hostSessionId || ag.sessionId === hostSessionId) {
      return ag;
    }
  }
  return undefined;
}

function extractDisposedHostSessionId(payload: unknown): string | null {
  if (typeof payload === "string" && payload.length > 0) return payload;
  if (!payload || typeof payload !== "object") return null;
  const rec = payload as {
    readonly id?: unknown;
    readonly sessionId?: unknown;
    readonly agent?: DshAgentLike;
    readonly session?: { readonly id?: unknown; readonly sessionId?: unknown };
  };
  if (rec.agent) {
    return rec.agent.id ?? rec.agent.session?.id ?? rec.agent.sessionId ?? null;
  }
  if (typeof rec.id === "string" && rec.id.length > 0) return rec.id;
  if (typeof rec.sessionId === "string" && rec.sessionId.length > 0) return rec.sessionId;
  if (rec.session && typeof rec.session.id === "string" && rec.session.id.length > 0) return rec.session.id;
  if (rec.session && typeof rec.session.sessionId === "string" && rec.session.sessionId.length > 0) {
    return rec.session.sessionId;
  }
  return null;
}

export class QuestionRouterController {
  private readonly engine: EngineForRuntime;
  private readonly ctx: HostContextLike;
  private readonly pendingTimeoutMs: number;
  private readonly pending = new Map<string, PendingSuspension>();
  private readonly disposers: Array<() => void> = [];

  constructor(deps: {
    readonly ctx: HostContextLike;
    readonly engine: EngineForRuntime;
    readonly pendingTimeoutMs?: number;
  }) {
    this.ctx = deps.ctx;
    this.engine = deps.engine;
    this.pendingTimeoutMs =
      typeof deps.pendingTimeoutMs === "number"
      && Number.isFinite(deps.pendingTimeoutMs)
      && deps.pendingTimeoutMs > 0
        ? deps.pendingTimeoutMs
        : DEFAULT_PENDING_QUESTION_TIMEOUT_MS;
  }

  attach(): () => void {
    if (typeof this.ctx.on !== "function") return () => {};

    const offRequest = this.ctx.on(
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
          const hostSessionId = req.agent?.id ?? req.agent?.session?.id ?? req.agent?.sessionId ?? req.sessionId ?? "";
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
    if (typeof offRequest === "function") this.disposers.push(offRequest);

    const handleDisposed = (payload: unknown): void => {
      const disposedId = extractDisposedHostSessionId(payload);
      if (!disposedId) return;
      this.abortPendingForSession(disposedId);
    };

    const offAgentDisposed = this.ctx.on("agent/disposed", handleDisposed);
    if (typeof offAgentDisposed === "function") this.disposers.push(offAgentDisposed);

    const offSessionDisposed = this.ctx.on("session/disposed", handleDisposed);
    if (typeof offSessionDisposed === "function") this.disposers.push(offSessionDisposed);

    return () => this.dispose();
  }

  private abortPendingForSession(hostSessionId: string): void {
    for (const [ticketId, susp] of [...this.pending.entries()]) {
      if (susp.sourceHostSessionId !== hostSessionId) continue;
      this.pending.delete(ticketId);
      susp.cleanup();
      this.engine.resolveQuestionTicket({
        ticketId,
        status: "aborted",
        handledByKind: "worker",
        handledById: "question-waterfall",
        attribution: {
          actorKind: "worker",
          actorId: "question-waterfall",
          onBehalfOf: null,
          recordedBy: "runtime:question-waterfall",
          delegationRef: null,
        },
      });
      const err = new Error(`Execution BOT session "${hostSessionId}" disposed while question was pending`) as Error & {
        code?: string;
      };
      err.code = "ASK_ABORTED";
      susp.reject(err);
    }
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
      let timer: ReturnType<typeof setTimeout> | null = null;
      let settled = false;

      const clearResources = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        req.signal?.removeEventListener("abort", onAbort);
      };

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        this.pending.delete(ticket.ticketId);
        clearResources();
        this.engine.resolveQuestionTicket({
          ticketId: ticket.ticketId,
          status: "aborted",
          handledByKind: "worker",
          handledById: "question-waterfall",
          attribution: {
            actorKind: "worker",
            actorId: "question-waterfall",
            onBehalfOf: null,
            recordedBy: "runtime:question-waterfall",
            delegationRef: null,
          },
        });
        const err = new Error("Execution BOT question was aborted before settlement") as Error & { code?: string };
        err.code = "ASK_ABORTED";
        reject(err);
      };

      const onTimeout = (): void => {
        if (settled) return;
        settled = true;
        this.pending.delete(ticket.ticketId);
        clearResources();
        const escalated = this.engine.escalateQuestionTicket({
          ticketId: ticket.ticketId,
          target: "human",
          leaderContext: `等待团队负责人答复已超时（${Math.round(this.pendingTimeoutMs / 1000)}s），已自动升级为人类必答并释放挂起状态。`,
          actorKind: "worker",
          actorId: "question-waterfall",
        });
        if (!escalated.ok) {
          this.engine.resolveQuestionTicket({
            ticketId: ticket.ticketId,
            status: "timed_out",
            handledByKind: "worker",
            handledById: "question-waterfall",
            attribution: {
              actorKind: "worker",
              actorId: "question-waterfall",
              onBehalfOf: null,
              recordedBy: "runtime:question-waterfall",
              delegationRef: null,
            },
          });
        }
        const err = new Error("Execution BOT question timed out waiting for leader") as Error & { code?: string };
        err.code = "ASK_TIMED_OUT";
        reject(err);
      };

      if (req.signal?.aborted) {
        onAbort();
        return;
      }
      req.signal?.addEventListener("abort", onAbort, { once: true });

      timer = setTimeout(onTimeout, this.pendingTimeoutMs);
      (timer as { unref?: () => void }).unref?.();

      this.pending.set(ticket.ticketId, {
        ticketId: ticket.ticketId,
        sourceHostSessionId: hostSessionId,
        agent: req.agent,
        callId: req.wait?.callId,
        resolve: (value) => {
          if (settled) return;
          settled = true;
          resolve(value);
        },
        reject: (reason) => {
          if (settled) return;
          settled = true;
          reject(reason);
        },
        cleanup: clearResources,
      });
    });
  }

  private notifyLeaderIfLive(
    ticketId: string,
    leaderSessionUid: string | null,
    leaderName: string,
    questions: readonly QuestionItemSpec[],
  ): void {
    // Strictly require an explicit leaderSessionUid resolved to a concrete hostSessionId.
    // NEVER broadcast/steer arbitrary online sessions when leaderSessionUid is null/unmapped!
    if (!leaderSessionUid || leaderSessionUid.trim().length === 0) return;

    try {
      const leaderHostSessionId = this.engine.getHostSessionIdByUid(leaderSessionUid);
      if (!leaderHostSessionId) return;

      const agents = safeService<AgentsRegistryLike>(this.ctx, "agents");
      const targetAgent = findExactAgentByHostId(agents, leaderHostSessionId);
      if (!targetAgent || typeof targetAgent.steer !== "function") return;

      const summary = questions.map((q) => `- [${q.id}] ${q.question}`).join("\n");
      targetAgent.steer({
        id: `msg_sf_${randomUUID()}`,
        role: "user",
        source: { kind: "user" },
        content: [
          {
            type: "text",
            text: `[SuperFish 提问路由 · ${leaderName}] 下级执行会话发来提问（单号 ${ticketId}），执行已暂停等待答复：\n${summary}\n若您可直接裁决，请调用 superfish_answer_question；若需人类拍板，请调用 superfish_escalate_question(target="human")。`,
          },
        ],
      });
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
    readonly recordedBy?: string;
    readonly onBehalfOf?: string | null;
    readonly delegationRef?: string | null;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): { readonly ok: true; readonly unblockedLive: boolean } | { readonly ok: false; readonly code: string; readonly message: string } {
    const existing = this.engine.getQuestionTicket(params.ticketId);
    if (!existing.ok) return { ok: false, code: existing.code, message: existing.message };

    const validated = validateAndNormalizeAnswers(existing.data.questions, params.answers);
    if (!validated.ok) {
      return { ok: false, code: validated.code, message: validated.message };
    }
    const normalized = validated.answers;
    const attribution: Partial<AttributionEnvelope> = {
      actorKind: params.actorKind,
      actorId: params.actorId,
      ...(params.onBehalfOf !== undefined ? { onBehalfOf: params.onBehalfOf } : {}),
      ...(params.recordedBy ? { recordedBy: params.recordedBy } : {}),
      ...(params.delegationRef !== undefined ? { delegationRef: params.delegationRef } : {}),
      ...(params.attribution ?? {}),
    };

    const resolved = this.engine.resolveQuestionTicket({
      ticketId: params.ticketId,
      status: "answered",
      answers: normalized,
      handledByKind: params.actorKind,
      handledById: params.actorId,
      attribution,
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
        const targetAgent = findExactAgentByHostId(agents, existing.data.sourceHostSessionId);
        if (uq?.answer && targetAgent) {
          const accepted = uq.answer(targetAgent, existing.data.dshCallId, payload);
          return { ok: true, unblockedLive: accepted };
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
    for (const off of this.disposers.reverse()) {
      try {
        off();
      } catch {
        /* ignore */
      }
    }
    this.disposers.length = 0;

    for (const [id, susp] of [...this.pending.entries()]) {
      this.pending.delete(id);
      susp.cleanup();
      const err = new Error("SuperFish unloaded while question was pending") as Error & { code?: string };
      err.code = "ASK_ABORTED";
      susp.reject(err);
    }
  }
}

export function installQuestionWaterfall(deps: {
  readonly ctx: HostContextLike;
  readonly engine: EngineForRuntime;
  readonly pendingTimeoutMs?: number;
}): QuestionRouterController {
  const controller = new QuestionRouterController(deps);
  controller.attach();
  return controller;
}
