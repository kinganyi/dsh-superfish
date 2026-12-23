import {
  CompanionError,
  type CompanionMessage,
  type CompanionRecord,
  type CompanionQuestion,
  type CompanionReply,
  type CompanionTurn,
} from "../domain/companion.ts";
import {
  isCompanionAttemptSuccessful,
  type CompanionAttemptReasonCode,
  type CompanionAttemptView,
  type FinalizeCompanionAttemptInput,
} from "../domain/companion-attempt.ts";
import type { HomeSnapshot } from "../domain/home.ts";
import type { CompanionStore } from "../storage/companion-store.ts";
import type { CompanionAttemptStore } from "../storage/companion-attempt-store.ts";
import { recordSource } from "./companion-evidence.ts";
import {
  inquireCompanion,
  isLocalCompanionInquiry,
  startCompanionContextV2Attempt,
  type CompanionPrestartedContextV2Attempt,
} from "./companion-inquiry.ts";
import type { CompanionContextV2Options } from "./companion-context-adapter.ts";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import {
  COMPANION_ATTEMPT_SAFE_MESSAGES,
  CompanionAttemptRuntimeError,
  companionAttemptThreadId,
  recordCompanionModelRunBestEffort,
  type CompanionModelRunObservation,
} from "./companion-attempt-runtime.ts";
import {
  appendCompanionStreamCancelled,
  appendCompanionStreamError,
  publishCompanionStreamFinalBestEffort,
  sweepCompanionStreamsBestEffort,
  type CompanionContextV2StreamOptions,
} from "./companion-attempt-stream.ts";

type InquiryRuntime = Pick<Parameters<typeof inquireCompanion>[0], "engine" | "llm" | "agentDefaultModel" | "agents">;
type Runtime = InquiryRuntime & {
  /**
   * Optional opt-in Context V2 configuration passed through to the inquiry. Omitting it keeps
   * the legacy path; HomeService never constructs a CompanionSelfStore or touches migrations.
   */
  readonly contextV2?: CompanionContextV2Options;
  /**
   * Optional per-thread factory (resolved after turn/thread validation, before inquiry).
   * When present it wins over `contextV2`; returning undefined keeps the legacy path for that turn.
   */
  readonly resolveContextV2?: (threadId: string | undefined) => CompanionContextV2Options | undefined;
};

/** Public handle for one background streaming ask; `done` settles exactly like `ask`. */
export interface CompanionStreamingAskHandle {
  readonly attemptId: string;
  readonly done: Promise<CompanionTurn>;
  /** Aborts only this attempt (through the registry when present). True when newly cancelled. */
  cancel(reasonCode?: CompanionAttemptReasonCode): boolean;
}

interface StreamingAskReservation {
  readonly active: AbortController;
  readonly contextV2: CompanionContextV2Options;
  readonly ledgerThreadId: string;
  readonly prestarted: CompanionPrestartedContextV2Attempt;
  readonly prepared: PreparedCompanionAsk;
}

interface PreparedCompanionAsk {
  readonly history: CompanionMessage[];
  readonly origin: CompanionRecord | null;
  readonly modelRef: string;
  readonly allowContext: boolean;
  readonly id: string;
  readonly createdAt: string;
  readonly records: CompanionRecord[];
}

/** One idempotent retry only; `finalize` is replay-safe, and a storage outage must stay visible. */
function finalizeAttemptWithRetry(
  store: CompanionAttemptStore,
  attemptId: string,
  input: FinalizeCompanionAttemptInput,
): boolean {
  for (let pass = 0; pass < 2; pass += 1) {
    try {
      const result = store.finalize(attemptId, input);
      if (result.ok) return isCompanionAttemptSuccessful(result.data);
    } catch {
      /* retry once; the persisted attempt remains the authority */
    }
  }
  return false;
}

/** One owner, one active turn. Never hold a DB transaction over the network. */
export class HomeService {
  readonly store: CompanionStore;
  private readonly deps: Runtime;
  private active?: AbortController;
  private disposed = false;

  constructor(store: CompanionStore, deps: Runtime) {
    this.store = store;
    this.deps = deps;
  }

  snapshot(): HomeSnapshot {
    const { engine, agentDefaultModel, llm } = this.deps;
    const profile = this.store.profile();
    const overview = engine.getOverview();
    const projects = engine.listProjects();
    const quiet = engine.getSetting("quiet_mode");
    let defaultRef: string | null = null;
    try {
      const selected = agentDefaultModel?.currentSelection?.();
      if (selected?.provider && selected.model) defaultRef = selected.provider + "/" + selected.model;
    } catch { /* A service hot-swap must not disable local records. */ }
    return {
      profile, defaultRef, hasRuntime: typeof llm?.stream === "function",
      quietMode: !quiet.ok || quiet.data?.enabled === true,
      recent: this.store.threads({ limit: 4 }),
      upcoming: this.store.records({ kind: "commitment", openOnly: true, limit: 4 }),
      due: this.store.dueCommitments(5),
      pendingProposals: this.store.pendingProposals({ limit: 10 }),
      ready: overview.ok ? (overview.data.counts.pendingDecisions ?? overview.data.counts.readyDecisions) : null,
      projects: projects.ok ? [...projects.data].sort((a, b) =>
        Number(b.status === "active") - Number(a.status === "active") ||
        b.openHumanQuestions - a.openHumanQuestions || b.progress.blockedLeaves - a.progress.blockedLeaves
      ).map(p => ({
        id: p.projectId, key: p.key, name: p.name, status: p.status, blocked: p.progress.blockedLeaves,
        questions: p.openHumanQuestions, progress: p.progress.label,
      })) : [],
    };
  }

  dispose(): void {
    this.disposed = true;
    this.active?.abort();
  }

  assertIdle(): void {
    if (this.disposed || this.active) throw new CompanionError("CONFLICT", "上一条回复正在生成，请稍候或先停止。");
  }

  private contextV2For(threadId: string | undefined): CompanionContextV2Options | undefined {
    return this.deps.resolveContextV2 ? this.deps.resolveContextV2(threadId) : this.deps.contextV2;
  }

  /**
   * The main SuperFish page is one continuous conversation: a message sent without a threadId
   * continues the most recent HOME thread (never the desktop-pet thread). The desktop bridge
   * always carries delivery:"desktop-pet" and keeps its own thread untouched.
   */
  private withDefaultHomeThread(input: CompanionQuestion): CompanionQuestion {
    const dbg = (data: unknown): void => {
      try { appendFileSync(join(process.cwd(), "default-home-debug.log"), JSON.stringify(data) + "\n"); } catch { /* ignore */ }
    };
    if (input.threadId !== undefined || input.delivery === "desktop-pet") return input;
    try {
      // A replay of the same request must keep its original input (request hash); never
      // rewrite it to the default thread.
      const replayed = this.store.replayTurn(input) !== null;
      dbg({ stage: "replay", replayed, threadCount: this.store.threads({ limit: 1 }).length });
      if (replayed) return input;
      // In production HomeService only receives resolveContextV2 (no deps.contextV2).
      if (this.store.threads({ limit: 1 }).length === 0) return input;
      const contextV2 = this.contextV2For(undefined);
      const attempts = contextV2?.attemptStore?.list({ limit: 200 }) ?? [];
      const latestHome = attempts.find((attempt) => attempt.surface === "home" && attempt.state === "final");
      dbg({ stage: "lookup", hasContext: contextV2 !== undefined, attempts: attempts.length, latestHome: latestHome?.threadId ?? null });
      if (latestHome === undefined) return input;
      const history = this.store.messages(latestHome.threadId, { limit: 40 });
      const last = history.at(-1);
      return last === undefined ? input : { ...input, threadId: latestHome.threadId, previousId: last.id };
    } catch (error) {
      dbg({ stage: "error", message: String(error), stack: error instanceof Error ? error.stack?.slice(0, 500) : undefined });
      return input;
    }
  }

  /**
   * A committed conversation turn can exist while its attempt is still `sent` when finalize
   * failed after `commitTurn`. A replay with the same requestId never calls the model: it either
   * confirms the already-committed ids idempotently or refuses a terminal non-success attempt.
   */
  private reconcileReplayedAttempt(
    store: NonNullable<CompanionContextV2Options["attemptStore"]>,
    attempt: CompanionAttemptView,
    prior: CompanionTurn,
    input: CompanionQuestion,
    stream?: CompanionContextV2StreamOptions,
  ): CompanionTurn {
    const delivery = input.delivery === "desktop-pet" ? "desktop-pet" : null;
    const surface = delivery === "desktop-pet" ? "desktop-pet" : "home";
    if (
      attempt.threadId !== prior.thread.id
      || attempt.previousMessageId !== (input.previousId ?? null)
      || attempt.surface !== surface
      || attempt.delivery !== delivery
    ) {
      throw new CompanionAttemptRuntimeError("ATTEMPT_CONFLICT", COMPANION_ATTEMPT_SAFE_MESSAGES.conflict);
    }
    switch (attempt.state) {
      case "final":
        if (attempt.assistantMessageId === prior.assistant.id && attempt.turnId === prior.user.id) {
          // A replay never recreates a broker session; this only finishes an already-open one.
          publishCompanionStreamFinalBestEffort(stream?.broker, store, input.requestId, prior);
          return prior;
        }
        throw new CompanionAttemptRuntimeError("ATTEMPT_CONFLICT", COMPANION_ATTEMPT_SAFE_MESSAGES.conflict);
      case "unknown":
        throw new CompanionAttemptRuntimeError("ATTEMPT_UNKNOWN", COMPANION_ATTEMPT_SAFE_MESSAGES.unknown);
      case "sent":
      case "receiving": {
        // Context V2 only commits a reply produced with finishKind === "stop".
        const finalized = finalizeAttemptWithRetry(store, attempt.id, {
          assistantMessageId: prior.assistant.id, turnId: prior.user.id, finishKind: "stop",
        });
        if (!finalized) {
          throw new CompanionAttemptRuntimeError(
            "ATTEMPT_FINALIZE_FAILED", COMPANION_ATTEMPT_SAFE_MESSAGES.finalizeFailed,
          );
        }
        // The committed ids are now confirmed final in the ledger; close an open buffer truthfully.
        publishCompanionStreamFinalBestEffort(stream?.broker, store, input.requestId, prior);
        return prior;
      }
      default:
        throw new CompanionAttemptRuntimeError("ATTEMPT_CONFLICT", COMPANION_ATTEMPT_SAFE_MESSAGES.replayTerminal);
    }
  }

  /**
   * Best-effort settlement after the model returned but the turn could not be committed. No
   * user-visible success exists, so `interrupted` (never `final`) is recorded when the attempt is
   * still non-terminal; a storage failure here simply leaves it for stale recovery.
   */
  private settleAttemptAfterModel(
    store: CompanionAttemptStore,
    requestId: string,
    action: "interrupt" | "unknown",
    reason: CompanionAttemptReasonCode,
    observation: CompanionModelRunObservation | null = null,
  ): void {
    try {
      const attempt = store.getByRequestId(requestId);
      if (!attempt || (attempt.state !== "sent" && attempt.state !== "receiving")) return;
      if (action === "interrupt") store.interrupt(attempt.id, { reasonCode: reason });
      else store.markUnknown(attempt.id, { reasonCode: reason });
      if (observation) {
        recordCompanionModelRunBestEffort(store, attempt.id, observation, {
          finishKind: observation.finishKind, errorCode: reason,
        });
      }
    } catch {
      /* The attempt stays non-terminal and remains visible to stale recovery. */
    }
  }

  /**
   * Best-effort broker terminal after a post-model failure (abort before commit, commit failure).
   * Only appends after the ledger actually reached a non-success terminal state, using the same
   * safe reason code; an explicit owner cancellation is reported as `cancelled`. Broker errors
   * never alter the thrown core error.
   */
  private settleStreamAfterModel(
    stream: CompanionContextV2StreamOptions | undefined,
    store: CompanionAttemptStore,
    requestId: string,
    fallbackReason: CompanionAttemptReasonCode,
  ): void {
    const broker = stream?.broker;
    if (!broker) return;
    let attempt: CompanionAttemptView | null = null;
    try {
      attempt = store.getByRequestId(requestId);
    } catch {
      attempt = null;
    }
    if (!attempt) return;
    if (attempt.state === "requested" || attempt.state === "sent" || attempt.state === "receiving" || attempt.state === "final") {
      return;
    }
    const reason = attempt.errorCode ?? fallbackReason;
    if (reason === "owner_cancelled") {
      appendCompanionStreamCancelled(broker, attempt.id, reason);
      return;
    }
    appendCompanionStreamError(broker, attempt.id, reason, "finalizing");
  }

  /**
   * `final` is written only after `commitTurn` succeeded. A successful finalize is followed by a
   * best-effort model-run accounting enrichment (usage is recorded only when actually observed).
   * A finalize failure makes the request fail with a safe retryable code; the same requestId
   * re-enters through `reconcileReplayedAttempt` and finalizes the committed ids without a model.
   */
  private finalizeCommittedAttempt(
    store: CompanionAttemptStore,
    requestId: string,
    turn: CompanionTurn,
    observation: CompanionModelRunObservation | null,
  ): void {
    const attempt = store.getByRequestId(requestId);
    if (!attempt) {
      if (!observation) return; // A local proposal/answer never entered the model/attempt path.
      throw new CompanionAttemptRuntimeError(
        "ATTEMPT_FINALIZE_FAILED", COMPANION_ATTEMPT_SAFE_MESSAGES.finalizeFailed,
      );
    }
    if (attempt.state === "final") {
      if (attempt.assistantMessageId === turn.assistant.id && attempt.turnId === turn.user.id) return;
      throw new CompanionAttemptRuntimeError(
        "ATTEMPT_FINALIZE_FAILED", COMPANION_ATTEMPT_SAFE_MESSAGES.finalizeFailed,
      );
    }
    const usage = observation?.usage ?? undefined;
    // Record actual model accounting before finalize: a finalize(usage) replay validates this
    // same run, while a usage-less finalize still leaves the pre-recorded run intact.
    if (observation) {
      recordCompanionModelRunBestEffort(store, attempt.id, observation, { finishKind: "stop", errorCode: null });
    }
    const finalized = finalizeAttemptWithRetry(store, attempt.id, {
      assistantMessageId: turn.assistant.id,
      turnId: turn.user.id,
      finishKind: "stop",
      ...(usage ? { usage } : {}),
    });
    if (!finalized) {
      throw new CompanionAttemptRuntimeError(
        "ATTEMPT_FINALIZE_FAILED", COMPANION_ATTEMPT_SAFE_MESSAGES.finalizeFailed,
      );
    }
  }

  private prepareNewAsk(input: CompanionQuestion, text: string): PreparedCompanionAsk {
    const { threadId, originId } = input;
    // Read enough rounds for conversationWindow to still select seven usable rounds after
    // local-only/pending/revoked-source rounds are filtered out.
    const history = threadId ? this.store.messages(threadId, { limit: 40 }) : [];
    if (threadId && !history.length) throw new CompanionError("NOT_FOUND", "对话不存在或已被删除。");
    if (input.previousId !== history.at(-1)?.id) {
      throw new CompanionError("CONFLICT", "这段对话已在别处更新，请重新打开后继续。");
    }
    const origin = originId ? this.store.getRecord(originId) : null;
    if (originId && origin?.kind !== "origin") throw new CompanionError("NOT_FOUND", "未找到该背景资料。");
    const { modelRef, allowContext, id, createdAt } = this.store.profile();
    const records = modelRef === "local" || !this.deps.llm?.stream ? [] : this.store.recall(text, 14);
    // Durable forget tombstones: the owner's own chat history stays intact above (previousId
    // validation uses the unfiltered list), but the model-facing projection sent through both
    // the legacy prompt and Context V2 must never include a forgotten message's text.
    const modelHistory = history.filter((message) => message.forgotten !== true);
    return { history: modelHistory, origin, modelRef, allowContext, id, createdAt, records };
  }

  async ask(input: CompanionQuestion, signal: AbortSignal): Promise<CompanionTurn> {
    return this.askCore(this.withDefaultHomeThread(input), signal);
  }

  /**
   * Start the same turn as `ask` in the background and return its already-open attempt stream
   * identity synchronously. Available only when the resolved Context V2 config has both an
   * attempt ledger and an in-memory stream broker. The attempt row and broker session are
   * claimed before return; the inquiry adopts that exact attempt (never begins twice).
   *
   * Replaying a committed request returns the stored turn and existing attempt id without
   * opening a new broker session or calling the model. Local/pending short-circuit answers are
   * not model attempts, so they are refused here before any attempt row is created.
   */
  startStreamingAsk(input: CompanionQuestion, signal: AbortSignal): CompanionStreamingAskHandle {
    this.assertIdle();
    input = this.withDefaultHomeThread(input);
    const text = input.text.trim();
    const prior = this.store.replayTurn({ ...input, text });
    if (prior) {
      const replayV2 = this.contextV2For(prior.thread.id);
      if (!replayV2?.attemptStore || !replayV2.stream?.broker) {
        throw new CompanionError("INVALID", "流式对话未启用。");
      }
      const attempt = replayV2.attemptStore.getByRequestId(input.requestId);
      if (!attempt) {
        throw new CompanionAttemptRuntimeError("ATTEMPT_CONFLICT", COMPANION_ATTEMPT_SAFE_MESSAGES.conflict);
      }
      const cancellation = replayV2.stream?.cancellation;
      return {
        attemptId: attempt.id,
        done: this.askCore(input, signal),
        cancel: (reasonCode: CompanionAttemptReasonCode = "owner_cancelled"): boolean => {
          if (!cancellation) return false;
          try {
            return cancellation.cancel(attempt.id, reasonCode).cancelled;
          } catch {
            return false;
          }
        },
      };
    }

    const prepared = this.prepareNewAsk(input, text);
    const contextV2 = this.contextV2For(input.threadId);
    if (!contextV2?.attemptStore || !contextV2.stream?.broker) {
      throw new CompanionError("INVALID", "流式对话未启用。");
    }
    signal.throwIfAborted();
    if (isLocalCompanionInquiry({
      text,
      origin: prepared.origin ?? undefined,
      modelRef: prepared.modelRef,
      allowContext: prepared.allowContext,
    })) {
      throw new CompanionAttemptRuntimeError("ATTEMPT_NOT_SENT", COMPANION_ATTEMPT_SAFE_MESSAGES.notSent);
    }

    let ownerId: string;
    try {
      ownerId = contextV2.selfStore.getIdentity().ownerId;
    } catch {
      throw new CompanionAttemptRuntimeError("ATTEMPT_NOT_SENT", COMPANION_ATTEMPT_SAFE_MESSAGES.notSent);
    }
    const ledgerThreadId = input.threadId ?? companionAttemptThreadId(ownerId, input.requestId);
    const prestarted = startCompanionContextV2Attempt(
      contextV2,
      { requestId: input.requestId, threadId: ledgerThreadId, previousMessageId: input.previousId ?? null },
      {
        text,
        originId: prepared.origin?.id ?? null,
        includeLocalHistory: input.includeLocalHistory === true,
        delivery: input.delivery ?? null,
      },
    );
    const active = new AbortController();
    this.active = active;
    const done = this.askCore(input, signal, { active, contextV2, ledgerThreadId, prestarted, prepared });
    void done.catch(() => {
      if (this.active === active) this.active = undefined;
    });
    return {
      attemptId: prestarted.attemptId,
      done,
      cancel: (reasonCode: CompanionAttemptReasonCode = "owner_cancelled"): boolean => {
        if (prestarted.cancelHandle) {
          try {
            return prestarted.cancelHandle.cancel(reasonCode).cancelled;
          } catch {
            return false;
          }
        }
        if (active.signal.aborted) return false;
        active.abort(reasonCode);
        return true;
      },
    };
  }

  private async askCore(
    input: CompanionQuestion,
    signal: AbortSignal,
    reservation?: StreamingAskReservation,
  ): Promise<CompanionTurn> {
    if (!reservation) this.assertIdle();
    const { threadId } = input;
    const text = input.text.trim();
    const prior = this.store.replayTurn({ ...input, text });
    if (prior) {
      const replayV2 = this.deps.contextV2?.attemptStore || this.deps.resolveContextV2
        ? this.contextV2For(prior.thread.id)
        : undefined;
      const replayAttempts = replayV2?.attemptStore;
      if (replayAttempts) {
        const attempt = replayAttempts.getByRequestId(input.requestId);
        if (attempt) return this.reconcileReplayedAttempt(replayAttempts, attempt, prior, input, replayV2?.stream);
      }
      return prior;
    }
    const { history, origin, modelRef, allowContext, id, createdAt, records } =
      reservation?.prepared ?? this.prepareNewAsk(input, text);
    const ctrl = reservation?.active ?? (this.active = new AbortController());
    const combined = AbortSignal.any([signal, ctrl.signal, AbortSignal.timeout(70000)]);
    let stream: CompanionContextV2StreamOptions | undefined;
    try {
      combined.throwIfAborted();
      let contextV2 = reservation?.contextV2 ?? this.contextV2For(threadId);
      // Phase II P3 default-off: carry only the validated requestId into the tool-loop session
      // mapping (never into a prompt). Absent runner -> the object is untouched.
      if (contextV2?.toolLoopRunner) contextV2 = { ...contextV2, toolLoopRequestId: input.requestId };
      stream = contextV2?.stream;
      let attemptStore: CompanionAttemptStore | undefined;
      let newThreadId: string | undefined;
      let modelRun: CompanionModelRunObservation | null = null;
      if (contextV2) {
        const callerObserver = contextV2.observeModelRun;
        if (contextV2.attemptStore) {
          attemptStore = contextV2.attemptStore;
          // The ledger needs a thread id before any model call. For a brand-new conversation
          // derive the real id deterministically and hand it to commitTurn, so
          // attempt.threadId === thread.id and same-requestId replays keep the same binding.
          let ownerId: string;
          try {
            ownerId = contextV2.selfStore.getIdentity().ownerId;
          } catch {
            throw new CompanionAttemptRuntimeError("ATTEMPT_NOT_SENT", COMPANION_ATTEMPT_SAFE_MESSAGES.notSent);
          }
          const ledgerThreadId = reservation?.ledgerThreadId
            ?? (threadId ?? companionAttemptThreadId(ownerId, input.requestId));
          if (threadId === undefined) newThreadId = ledgerThreadId;
          contextV2 = {
            ...contextV2,
            attemptRequest: {
              requestId: input.requestId,
              threadId: ledgerThreadId,
              previousMessageId: input.previousId ?? null,
            },
            observeModelRun: (observation) => {
              modelRun = observation;
              try { callerObserver?.(observation); } catch { /* diagnostics only */ }
            },
          };
        } else if (callerObserver) {
          contextV2 = {
            ...contextV2,
            observeModelRun: (observation) => {
              modelRun = observation;
              try { callerObserver(observation); } catch { /* diagnostics only */ }
            },
          };
        }
      }
      const reply = await inquireCompanion({
        engine: this.deps.engine, llm: this.deps.llm, agentDefaultModel: this.deps.agentDefaultModel,
        agents: this.deps.agents, signal: combined, modelRef, allowContext, identity: { id, createdAt },
        ...(contextV2 ? { contextV2 } : {}),
        ...(reservation ? { prestartedContextV2Attempt: reservation.prestarted } : {}),
        delivery: input.delivery,
        localRecords: () => this.store.ownerRecall(text),
        records, history, text, origin: origin ?? undefined,
        includeLocalHistory: input.includeLocalHistory === true,
        currentRecord: id => {
          const r = this.store.getRecord(id);
          return r ? { ...recordSource(r), done: r.done } : null;
        },
      });
      if (attemptStore) {
        try {
          combined.throwIfAborted();
        } catch (error) {
          // The model returned but the caller went away before anything was committed.
          this.settleAttemptAfterModel(
            attemptStore, input.requestId, "unknown",
            signal.aborted ? "client_disconnected" : ctrl.signal.aborted ? "owner_cancelled" : "provider_timeout",
            modelRun,
          );
          this.settleStreamAfterModel(
            stream, attemptStore, input.requestId,
            signal.aborted ? "client_disconnected" : ctrl.signal.aborted ? "owner_cancelled" : "provider_timeout",
          );
          throw error;
        }
      } else {
        combined.throwIfAborted();
      }
      // `localAnswer` marks every locally produced reply `localOnly: true`, including
      // fallbacks while a model is selected. Never derive that boundary from `modelRef`.
      const commitReply: CompanionReply = reply.localOnly ? { ...reply, localOnly: true } : reply;
      let committed: CompanionTurn;
      try {
        committed = this.store.commitTurn({
          ...input, text,
          ...(newThreadId === undefined ? {} : { newThreadId }),
          reply: commitReply,
        });
      } catch (error) {
        if (!attemptStore) throw error;
        // `commitTurn` is transactional; only a real landed turn may proceed to finalize. If the
        // error happened after the transaction committed, recover it via the stored requestId.
        let landed: CompanionTurn | null = null;
        try {
          landed = this.store.replayTurn({ ...input, text });
        } catch {
          landed = null;
        }
        if (landed && landed.assistant.text === reply.text) {
          committed = landed;
        } else {
          // The model returned, but no assistant message was committed: never final.
          this.settleAttemptAfterModel(
            attemptStore, input.requestId, "interrupt",
            signal.aborted ? "client_disconnected" : ctrl.signal.aborted ? "owner_cancelled" : "result_missing",
            modelRun,
          );
          this.settleStreamAfterModel(
            stream, attemptStore, input.requestId,
            signal.aborted ? "client_disconnected" : ctrl.signal.aborted ? "owner_cancelled" : "result_missing",
          );
          throw error;
        }
      }
      if (attemptStore) {
        this.finalizeCommittedAttempt(attemptStore, input.requestId, committed, modelRun);
        // Success path: `final` is appended only now, after commitTurn + ledger finalize both
        // succeeded. `publish…` best effort: a broker failure cannot undo the committed reply.
        publishCompanionStreamFinalBestEffort(stream?.broker, attemptStore, input.requestId, committed);
      }
      return committed;
    } finally {
      sweepCompanionStreamsBestEffort(stream?.broker);
      if (this.active === ctrl) this.active = undefined;
    }
  }
}
