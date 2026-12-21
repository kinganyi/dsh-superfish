import { CompanionError, type CompanionQuestion, type CompanionTurn } from "../domain/companion.ts";
import type { HomeSnapshot } from "../domain/home.ts";
import type { CompanionStore } from "../storage/companion-store.ts";
import { recordSource } from "./companion-evidence.ts";
import { inquireCompanion } from "./companion-inquiry.ts";
import type { CompanionContextV2Options } from "./companion-context-adapter.ts";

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

  async ask(input: CompanionQuestion, signal: AbortSignal): Promise<CompanionTurn> {
    this.assertIdle();
    const { threadId, originId } = input;
    const text = input.text.trim();
    const prior = this.store.replayTurn({ ...input, text });
    if (prior) return prior;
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
    const ctrl = this.active = new AbortController();
    const combined = AbortSignal.any([signal, ctrl.signal, AbortSignal.timeout(70000)]);
    try {
      combined.throwIfAborted();
      const contextV2 = this.deps.resolveContextV2
        ? this.deps.resolveContextV2(threadId)
        : this.deps.contextV2;
      const reply = await inquireCompanion({
        engine: this.deps.engine, llm: this.deps.llm, agentDefaultModel: this.deps.agentDefaultModel,
        agents: this.deps.agents, signal: combined, modelRef, allowContext, identity: { id, createdAt },
        ...(contextV2 ? { contextV2 } : {}),
        delivery: input.delivery,
        localRecords: () => this.store.ownerRecall(text),
        records, history, text, origin: origin ?? undefined,
        includeLocalHistory: input.includeLocalHistory === true,
        currentRecord: id => {
          const r = this.store.getRecord(id);
          return r ? { ...recordSource(r), done: r.done } : null;
        },
      });
      combined.throwIfAborted();
      // `localAnswer` marks every locally produced reply `localOnly: true`, including
      // fallbacks while a model is selected. Never derive that boundary from `modelRef`.
      return this.store.commitTurn({ ...input, text, reply: reply.localOnly ? { ...reply, localOnly: true } : reply });
    } finally {
      this.active = undefined;
    }
  }
}
