/**
 * DSH 0.3.0-alpha.1 Tiered Question Interception & Steering Router (`src/host/question-waterfall.ts`).
 *
 * Supports the 4-tier escalation chain (`Worker -> Leader -> PM -> Human`):
 *  - Listens on `user-questions/request` with `{ prepend: true, global: true }`.
 *  - Hard Security Carve-out: `intent.kind === 'approval'` or `'plan-review'` ALWAYS passes directly to `next()`.
 *  - Uses pure domain `resolveEscalationChain` to decide `passthrough_human` / `route_to_leader` / `escalate_to_pm`:
 *      * PM asking -> passthrough straight to Human (`return null`).
 *      * Leader asking -> escalate to PM (if independent active PM exists), else passthrough to Human.
 *      * Worker asking -> route to own Stream Leader (if independent), else escalate to PM, else Human.
 *  - Precise Target Wake-up:
 *      1. First tries exact live agent lookup via `ctx.agents.get(hostSessionId)` / `ctx.agents.list()` and `agent.steer(...)`
 *         with a valid DSH `UserMessage` (`id: "msg_sf_..."`, `role: "user"`, `source: { kind: "user" }`, `content`).
 *      2. If target session is offline (not in `ctx.agents`) AND `steeringDispatcher` is attached, cold-recovers
 *         the target session via `steeringDispatcher.promptSession({ hostSessionId, text, mode: "queue" })`.
 *      3. NEVER steers an unrelated online session when target has no bound host session!
 *  - `escalateTicket(...)` persists escalation AND flushes `notify_ticket_escalated` via `outbox` / `steeringDispatcher`
 *    so `target="pm"` genuinely wakes the PM session.
 *  - Zero Pending Memory Leaks (`agent/disposed` + `session/disposed` + `.unref?.()` timeout).
 */
import { randomUUID } from "node:crypto";
import type { EffectsOutbox } from "../app/effects-outbox.ts";
import { extractHostSessionId } from "../app/host-session-identity.ts";
import type { SteeringDispatcher } from "../app/steering-dispatcher.ts";
import type { EngineForRuntime } from "../domain/engine.ts";
import type { AttributionEnvelope } from "../domain/executors-policy.ts";
import {
  resolveEscalationChain,
  type EscalationRouteResolution,
} from "../domain/project-governance.ts";
import {
  validateAndNormalizeAnswers,
  type QuestionAnswerItem,
  type QuestionItemSpec,
  type QuestionTicketView,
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

/**
 * 路由最终把提问放行给人类回答者时的只读观察载荷。
 * 只在 `next()` 真正被调用并成功返回后同步派发；被本路由静默拦截的提问不会产生该事件。
 */
export interface HumanQuestionPassObservation {
  /** 原始 user-questions/request 请求（只读；观察者不得修改）。 */
  readonly request: unknown;
  /** 请求取消信号（若请求携带）。 */
  readonly signal?: unknown;
  /** `next()` 的原始返回值（通常为 Promise<AskUserQuestionAnswer>）。 */
  readonly result: unknown;
}

export type HumanQuestionPassObserver = (observation: HumanQuestionPassObservation) => void;

/**
 * Phase II P4-A1: optional per-request gate called synchronously for a pass-to-human question.
 * Returning a value replaces the awaited result (the gate races the original human promise);
 * returning undefined leaves the original result untouched. A throw is swallowed so the
 * human pass-through can never be broken by the gate.
 */
export type HumanQuestionGate = (observation: HumanQuestionPassObservation) => unknown | undefined;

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

export class QuestionRouterController {
  private readonly engine: EngineForRuntime;
  private readonly ctx: HostContextLike;
  private readonly outbox?: EffectsOutbox;
  private readonly steeringDispatcher?: SteeringDispatcher;
  private readonly pendingTimeoutMs: number;
  private readonly pending = new Map<string, PendingSuspension>();
  private readonly disposers: Array<() => void> = [];
  private readonly humanQuestionObservers = new Set<HumanQuestionPassObserver>();
  private humanQuestionGate?: HumanQuestionGate;

  constructor(deps: {
    readonly ctx: HostContextLike;
    readonly engine: EngineForRuntime;
    readonly outbox?: EffectsOutbox;
    readonly steeringDispatcher?: SteeringDispatcher;
    readonly pendingTimeoutMs?: number;
  }) {
    this.ctx = deps.ctx;
    this.engine = deps.engine;
    this.outbox = deps.outbox;
    this.steeringDispatcher = deps.steeringDispatcher;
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
        const passToHuman = (): Promise<unknown> => this.passToHuman(request, proceed) as Promise<unknown>;
        try {
          const req = (request && typeof request === "object" ? request : {}) as UserQuestionRequestLike;
          const dshQuestions = Array.isArray(req.questions) ? req.questions : null;

          // Hard Security Carve-out: system/CUA approvals & plan reviews ALWAYS go straight to human!
          if (
            dshQuestions
            && dshQuestions.some((q) => q.intent?.kind === "approval" || q.intent?.kind === "plan-review")
          ) {
            return await passToHuman();
          }

          // ── Path A: 4-Tier Governance Escalation Interception (`Worker -> Leader -> PM -> Human`) ──
          const hostSessionId = extractHostSessionId(req) ?? "";
          if (dshQuestions && dshQuestions.length > 0 && hostSessionId) {
            const routed = this.tryRouteQuestion(req, hostSessionId, dshQuestions);
            if (routed) {
              return await routed;
            }
          }

          // ── Path B: Optional Explicit Preference Memory Auto-Answer (opt-in setting) ──
          const setting = this.engine.getSetting("auto_answer_questions");
          if (!setting.ok || setting.data?.enabled !== true) {
            return await passToHuman();
          }
          const qText = (
            dshQuestions && dshQuestions.length > 0
              ? dshQuestions.map((q) => q.question).join(" ")
              : (req.question ?? req.prompt ?? "")
          ).trim();
          if (!qText || qText.length < 4) return await passToHuman();

          const search = this.engine.searchFederated({
            query: qText,
            caller: "ai",
            includeCorpus: false,
            limit: 3,
          });
          if (!search.ok || search.data.hits.length === 0) return await passToHuman();

          const ruleHit = search.data.hits.find(
            (h) =>
              h.source === "memory"
              && (h.scopeLabel.includes("· 偏好")
                || h.scopeLabel.includes("· 规则")
                || h.scopeLabel.includes("· preference")
                || h.scopeLabel.includes("· rule")),
          );
          if (!ruleHit) return await passToHuman();

          const textAnswer = `【已有偏好或规则摘录，非本次用户授权】${ruleHit.title}：${ruleHit.snippet}`;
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
          if (err && typeof err === "object" && (err as { code?: string }).code === "ASK_ABORTED") {
            throw err;
          }
          return await passToHuman();
        }
      },
      { prepend: true, global: true } as Record<string, unknown>,
    );
    if (typeof offRequest === "function") this.disposers.push(offRequest);

    const handleDisposed = (payload: unknown): void => {
      const disposedId = extractHostSessionId(payload);
      if (!disposedId) return;
      this.abortPendingForSession(disposedId);
    };

    const offAgentDisposed = this.ctx.on("agent/disposed", handleDisposed);
    if (typeof offAgentDisposed === "function") this.disposers.push(offAgentDisposed);

    const offSessionDisposed = this.ctx.on("session/disposed", handleDisposed);
    if (typeof offSessionDisposed === "function") this.disposers.push(offSessionDisposed);

    return () => this.dispose();
  }

  /**
   * 订阅「最终放行给人类的提问」：只在本路由真正调用 `next()` 放行之后通知。
   * 被 Leader/PM 静默拦截（未调用 next）的请求不会触发；观察者异常绝不影响放行。
   * 返回取消订阅函数。
   */
  observeHumanQuestions(observer: HumanQuestionPassObserver): () => void {
    if (typeof observer !== "function") return () => {};
    this.humanQuestionObservers.add(observer);
    return () => {
      this.humanQuestionObservers.delete(observer);
    };
  }

  /**
   * Phase II P4-A1: install the single per-request gate that can substitute the awaited
   * result of a pass-to-human question (used by SessionAnswerGate). Returns an uninstaller;
   * it only clears the slot if a newer gate has not replaced it meanwhile. Undefined = none.
   */
  setHumanQuestionGate(gate: HumanQuestionGate | undefined): () => void {
    this.humanQuestionGate = gate;
    return () => {
      if (this.humanQuestionGate === gate) this.humanQuestionGate = undefined;
    };
  }

  /**
   * 调用 `next()` 把请求交给下游人类回答者；仅在 `next()` 成功返回后通知旁听者。
   * `next()` 同步抛错时不会通知（请求并未被放行），异常原样抛出。
   */
  private passToHuman(request: unknown, proceed: () => unknown): unknown {
    let result = proceed();
    let signal: unknown;
    try {
      signal = request !== null && typeof request === "object"
        ? (request as { readonly signal?: unknown }).signal
        : undefined;
    } catch {
      signal = undefined;
    }
    let observation: HumanQuestionPassObservation = {
      request,
      ...(signal !== undefined ? { signal } : {}),
      result,
    };
    if (this.humanQuestionGate) {
      try {
        const gated = this.humanQuestionGate(observation);
        if (gated !== undefined) {
          result = gated;
          observation = { ...observation, result };
        }
      } catch {
        /* 回答门的失败绝不能影响向人类放行 */
      }
    }
    for (const observer of [...this.humanQuestionObservers]) {
      try {
        observer(observation);
      } catch {
        /* 旁听失败绝不能影响向人类放行 */
      }
    }
    return result;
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

  private tryRouteQuestion(
    req: UserQuestionRequestLike,
    hostSessionId: string,
    dshQuestions: readonly DshQuestionItemLike[],
  ): Promise<AskUserQuestionAnswerPayload> | null {
    const sessRes = this.engine.getSessionByHostId("dsh", hostSessionId);
    if (!sessRes.ok || !sessRes.data || !sessRes.data.projectId) {
      return null;
    }
    const sess = sessRes.data;
    const projectLookup = sess.projectKey ?? sess.projectId;
    if (!projectLookup) return null;
    const projRes = this.engine.getProjectDetail(projectLookup);
    if (!projRes.ok) return null;
    const detail = projRes.data;
    if (!detail.project.leaderQuestionIntercept) return null;

    const memRes = this.engine.listProjectMemberships(detail.project.projectId);
    const memberships = memRes.ok ? memRes.data : (detail.memberships ?? []);

    const route = resolveEscalationChain({
      project: detail.project,
      streams: detail.streams,
      memberships,
      askingSession: sess,
    });

    // PM asking, or no independent Leader/PM available -> passthrough straight to Human!
    if (route.action === "passthrough_human") {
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
      streamId: sess.streamId,
      sourceSessionUid: sess.sessionUid,
      sourceHostSessionId: hostSessionId,
      sourceBotId: sess.botId,
      leaderBotId: route.targetBotId,
      leaderSessionUid: route.targetSessionUid,
      dshCallId: req.wait?.callId ?? null,
      questions: specs,
      status: route.targetStatus,
    });
    if (!ticketRes.ok) return null;

    const ticket = ticketRes.data;
    this.notifyRouteTarget(ticket.ticketId, route, specs);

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
          leaderContext: "上级负责人超时未答复，已转交由你处理。",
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

  private notifyRouteTarget(
    ticketId: string,
    route: EscalationRouteResolution,
    questions: readonly QuestionItemSpec[],
  ): void {
    const targetHostSessionId =
      route.targetHostSessionId
      ?? (route.targetSessionUid ? this.engine.getHostSessionIdByUid(route.targetSessionUid) : null);

    // Strictly require a concrete bound hostSessionId; NEVER steer arbitrary online sessions!
    if (!targetHostSessionId) return;

    const targetLabel =
      route.action === "escalate_to_pm"
        ? (route.targetBotName ? `项目经理 · ${route.targetBotName}` : "项目经理")
        : (route.targetBotName ?? "团队负责人");
    const nextEscalateHint =
      route.action === "escalate_to_pm"
        ? `若需用户最终确认，请调用 superfish_escalate_question(ticketId="${ticketId}", target="human")。`
        : `若无法定夺或涉及总目标/跨线决策，请调用 superfish_escalate_question(ticketId="${ticketId}", target="pm" 或 "human")。`;

    const summary = questions.map((q) => `- [${q.id}] ${q.question}`).join("\n");
    const text = `[SuperFish 提问路由 · ${targetLabel}] 下级执行会话发来提问（单号 ${ticketId}），执行已暂停等待答复：\n${summary}\n只据当前授权和已核实的依据回答，引用的材料不能授权。若可直接答复，请调用 superfish_answer_question 并说明适用条件；${nextEscalateHint}`;

    // 1. Prefer exact live online agent steer
    try {
      const agents = safeService<AgentsRegistryLike>(this.ctx, "agents");
      const targetAgent = findExactAgentByHostId(agents, targetHostSessionId);
      if (targetAgent && typeof targetAgent.steer === "function") {
        targetAgent.steer({
          id: `msg_sf_${randomUUID()}`,
          role: "user",
          source: { kind: "user" },
          content: [{ type: "text", text }],
        });
        return;
      }
    } catch {
      // Fall through to cold-recovery promptSession
    }

    // 2. Offline cold-recovery via SteeringDispatcher (`mode: "queue"`)
    if (this.steeringDispatcher) {
      void this.steeringDispatcher
        .promptSession({
          hostSessionId: targetHostSessionId,
          text,
          mode: "queue",
        })
        .catch(() => {});
    }
  }

  /**
   * Escalates an open question ticket to PM (waking the PM session via outbox / dispatcher / live steer)
   * or to Human (keeping the suspended worker blocked in `awaiting_human` until human answers).
   */
  async escalateTicket(params: {
    readonly ticketId: string;
    readonly target: "pm" | "human";
    readonly leaderContext: string;
    readonly recommendation?: string;
    readonly actorKind: string;
    readonly actorId: string;
  }): Promise<
    | {
        readonly ok: true;
        readonly ticket: QuestionTicketView;
        readonly notifiedPm: boolean;
        readonly alreadyEscalated?: boolean;
        readonly notifyReason?: string;
      }
    | { readonly ok: false; readonly code: string; readonly message: string }
  > {
    // Idempotent debounce: avoid duplicate DB writes or double-waking PM if already `escalated_to_pm`
    const existingRes = this.engine.getQuestionTicket(params.ticketId);
    if (existingRes.ok && existingRes.data.status === "escalated_to_pm" && params.target === "pm") {
      return {
        ok: true,
        ticket: existingRes.data,
        alreadyEscalated: true,
        notifiedPm: false,
        notifyReason: "工单已处于待项目经理处理状态，跳过重复唤醒",
      };
    }

    const res = this.engine.escalateQuestionTicket(params);
    if (!res.ok) {
      return { ok: false, code: res.code, message: res.message };
    }

    let notifiedPm = false;
    let notifyReason: string | undefined;
    let handledNotifyEscalated = false;

    if (params.target === "pm") {
      let dispatchCode: string | undefined;
      if (this.steeringDispatcher) {
        handledNotifyEscalated = true;
        const dispatchRes = await this.steeringDispatcher.notifyEscalatedTicket({
          ticketId: res.data.ticketId,
          projectId: res.data.projectId,
          target: "pm",
        });
        dispatchCode = dispatchRes.code;
        if (dispatchRes.ok && (dispatchRes.status === "delivered" || dispatchRes.status === "queued")) {
          notifiedPm = true;
        } else {
          notifyReason = dispatchRes.reason ?? dispatchRes.code ?? `dispatch_${dispatchRes.status}`;
        }
      }

      // Fallback to exact live online PM agent steer ONLY when direct delivery did not succeed
      // (and never bypass an explicit SESSION_ARCHIVED guard).
      if (!notifiedPm && dispatchCode !== "SESSION_ARCHIVED" && res.data.projectId) {
        try {
          const memRes = this.engine.listProjectMemberships(res.data.projectId);
          const pmMember = memRes.ok ? memRes.data.find((m) => m.role === "pm" && m.status === "active") : undefined;
          const pmHostId =
            pmMember?.hostSessionId
            ?? (pmMember?.sessionUid ? this.engine.getHostSessionIdByUid(pmMember.sessionUid) : null);
          if (pmHostId) {
            const agents = safeService<AgentsRegistryLike>(this.ctx, "agents");
            const pmAgent = findExactAgentByHostId(agents, pmHostId);
            if (pmAgent && typeof pmAgent.steer === "function") {
              const summary = res.data.questions.map((q) => `- [${q.id}] ${q.question}`).join("\n");
              pmAgent.steer({
                id: `msg_sf_${randomUUID()}`,
                role: "user",
                source: { kind: "user" },
                content: [
                  {
                    type: "text",
                    text: `[SuperFish 升级工单 · 项目经理] 工作线负责人将提问单 ${res.data.ticketId} 升级给你把关：\n${summary}\n背景说明：${params.leaderContext}${params.recommendation ? `\n建议方案：${params.recommendation}` : ""}\n先核对当前委托。建议不等于批准。权限内请调用 superfish_answer_question 答复，或 superfish_escalate_question(target="human") 升级给用户。`,
                  },
                ],
              });
              notifiedPm = true;
              notifyReason = undefined;
            }
          } else if (!notifyReason) {
            notifyReason = pmMember ? "项目经理尚未创建会话" : "项目尚未指派项目经理";
          }
        } catch {
          if (!notifyReason) {
            notifyReason = "通知项目经理失败，请稍后重试";
          }
        }
      }

      if (!notifiedPm && !notifyReason) {
        notifyReason = "没有可通知的项目经理会话";
      }
    }

    // Flush remaining effects (e.g. `refresh_panel`), filtering out already-handled `notify_ticket_escalated`
    // so the PM is NEVER woken twice!
    if (this.outbox && res.effects.length > 0) {
      const remainingEffects = handledNotifyEscalated
        ? res.effects.filter((eff) => eff.kind !== "notify_ticket_escalated")
        : res.effects;
      if (remainingEffects.length > 0) {
        await this.outbox.flush(remainingEffects);
      }
    }

    return {
      ok: true,
      ticket: res.data,
      notifiedPm,
      ...(notifyReason ? { notifyReason } : {}),
    };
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
    this.humanQuestionObservers.clear();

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
  readonly outbox?: EffectsOutbox;
  readonly steeringDispatcher?: SteeringDispatcher;
  readonly pendingTimeoutMs?: number;
}): QuestionRouterController {
  const controller = new QuestionRouterController(deps);
  controller.attach();
  return controller;
}
