/**
 * W4 M2 FE R2 — real host composer draft writer for "放入目标输入框草稿".
 *
 * The DSH 0.4.0-rc.1 client exposes an official draft seam:
 *   ctx.sessions.retain(sessionId, { source }) -> SessionReference
 *   binding.ctx.get('conversation').input.requestDraftInitialization(binding, { prompt, whenDraftExists })
 * (`packages/client/ui-conversation/src/client/contract/input.ts`).
 * We retain the target session, write its composer draft through that seam, then switch the
 * main view to it (`uiWorkspace.openSession`) so the user actually sees the text in the box.
 * No backend dead table (`sf_forward_drafts`) is involved any more.
 */

export type HostDraftWriteResult =
  | { readonly ok: true; readonly via: "host"; readonly message: string }
  | { readonly ok: false; readonly message: string };

export type HostDraftWriter = (
  targetHostSessionId: string,
  text: string,
) => HostDraftWriteResult | Promise<HostDraftWriteResult>;

let activeHostDraftWriter: HostDraftWriter | null = null;

/** Registered by `registerNativeSlots(ctx)` from the live Cordis client context. */
export function setActiveHostDraftWriter(writer: HostDraftWriter | null): void {
  activeHostDraftWriter = writer;
}

export function getActiveHostDraftWriter(): HostDraftWriter | null {
  return activeHostDraftWriter;
}

interface CtxLike {
  get?: (name: string) => unknown;
}

interface SessionsLike {
  retain?: (target: string, options: { source: string }) => {
    readonly binding?: unknown;
    readonly ready?: Promise<unknown> | unknown;
    release?: () => void;
  };
  binding?: (target: string) => unknown;
}

interface ConversationLike {
  input?: {
    requestDraftInitialization?: (
      binding: unknown,
      options: { prompt: string; whenDraftExists?: "replace" | "append" | "keep" },
    ) => "applied" | "preserved" | "blocked";
  };
}

interface WorkspaceLike {
  openSession?: (sessionId: string) => void;
}

/**
 * Build a writer over the live DSH client context. Returns null when the context has no
 * `get` accessor (unit-test mocks); a returned writer still reports failure honestly.
 */
export function createHostDraftWriter(ctx: unknown): HostDraftWriter | null {
  const c = ctx as CtxLike | null | undefined;
  if (!c || typeof c.get !== "function") return null;
  return async (targetHostSessionId: string, text: string): Promise<HostDraftWriteResult> => {
    const id = String(targetHostSessionId ?? "").trim();
    if (!id) return { ok: false, message: "没有找到目标会话，无法写入草稿" };
    let sessions: SessionsLike | undefined;
    let conversation: ConversationLike | undefined;
    let workspace: WorkspaceLike | undefined;
    try {
      sessions = c.get!("sessions") as SessionsLike | undefined;
      conversation = c.get!("conversation") as ConversationLike | undefined;
      workspace = c.get!("uiWorkspace") as WorkspaceLike | undefined;
    } catch {
      return { ok: false, message: "当前宿主不支持直接写入其它会话草稿，请勾选「立即发送」把内容投递到目标会话队列" };
    }
    if (!sessions || typeof sessions.retain !== "function" || !conversation?.input?.requestDraftInitialization) {
      return { ok: false, message: "当前宿主不支持直接写入其它会话草稿，请勾选「立即发送」把内容投递到目标会话队列" };
    }
    if (!workspace || typeof workspace.openSession !== "function") {
      return { ok: false, message: "当前宿主不支持切换到目标会话，请勾选「立即发送」把内容投递到目标会话队列" };
    }
    let reference: ReturnType<NonNullable<SessionsLike["retain"]>> | null = null;
    try {
      reference = sessions.retain(id, { source: "dsh-superfish-forward-draft" });
      try {
        await reference.ready;
      } catch {
        /* binding may still be usable; checked below */
      }
      const binding = reference?.binding ?? sessions.binding?.(id);
      if (!binding) return { ok: false, message: "目标会话当前不可用，请确认目标会话仍然存在" };
      const input = conversation.input.requestDraftInitialization;
      const result = input(binding, { prompt: text, whenDraftExists: "append" });
      if (result === "blocked") {
        return { ok: false, message: "目标会话正在提交中，暂时不能写入草稿，请稍后再试" };
      }
      if (result === "preserved") {
        return { ok: false, message: "目标输入框已有内容，未覆盖原草稿；可改用「立即发送」投递到会话队列" };
      }
      try {
        workspace.openSession(id);
      } catch {
        return { ok: false, message: "已写入草稿但未能切换到目标会话，请手动打开目标会话" };
      }
      return { ok: true, via: "host", message: "已放入目标输入框草稿，由你确认后再发" };
    } catch {
      return { ok: false, message: "未能写入目标会话草稿，请稍后重试" };
    } finally {
      try {
        reference?.release?.();
      } catch {
        /* release must never throw into the UI */
      }
    }
  };
}
