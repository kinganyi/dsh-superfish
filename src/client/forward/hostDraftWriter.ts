/**
 * Real host composer draft writer for「发送到对话框」。
 *
 * Uses the official DSH 0.4.0-rc.1 client draft seam:
 *   ctx.get('sessions').retain(hostSessionId, { source }) -> SessionReference
 *   conversation.input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'append' })
 *   uiWorkspace.openSession(hostSessionId)
 *
 * The same host `uiWorkspace.openSession` seam is exposed as a `HostSessionOpener` so「直接发送」
 * can jump to the target session after a real delivery receipt (without writing a draft).
 *
 * Never calls requestDraftInitialization unbound (it depends on `this.shellFor` internally — call it on conversation.input!).
 * No backend dead draft table (`sf_forward_drafts`) is involved.
 */

export type HostDraftWriteResult =
  | { readonly ok: true; readonly via: "host"; readonly message: string }
  | { readonly ok: false; readonly message: string };

export type HostDraftWriter = (
  targetHostSessionId: string,
  text: string,
) => HostDraftWriteResult | Promise<HostDraftWriteResult>;

/** Opens an existing host session by its host session id; returns false when navigation is unavailable. */
export type HostSessionOpener = (targetHostSessionId: string) => boolean;

let activeHostDraftWriter: HostDraftWriter | null = null;
const openerByWriter = new WeakMap<HostDraftWriter, HostSessionOpener>();

export function setActiveHostDraftWriter(writer: HostDraftWriter | null): void {
  activeHostDraftWriter = writer;
}

export function getActiveHostDraftWriter(): HostDraftWriter | null {
  return activeHostDraftWriter;
}

/** Host session opener belonging to the given draft writer, or the active writer when omitted. */
export function getHostSessionOpener(writer: HostDraftWriter | null = activeHostDraftWriter): HostSessionOpener | null {
  return writer ? openerByWriter.get(writer) ?? null : null;
}

interface SessionsLike {
  retain?: (target: string, options: { source: "controllerOperation"; facets: { conversation: true } }) => {
    readonly binding?: unknown;
    release?: () => void;
  };
  binding?: (target: string) => unknown;
}

interface ConversationInputLike {
  requestDraftInitialization?: (
    binding: unknown,
    options: { prompt: string; whenDraftExists: "append" },
  ) => "applied" | "preserved" | "blocked";
}

interface ConversationLike {
  readonly input?: ConversationInputLike;
}

interface WorkspaceLike {
  openSession?: (sessionId: string) => void;
}

export function createHostDraftWriter(ctx: unknown): HostDraftWriter | null {
  const c = ctx as { get?: (name: string) => unknown } | null | undefined;
  if (!c || typeof c.get !== "function") return null;
  const getFn = c.get;
  const getService = (name: string): unknown => getFn.call(c, name);
  const writer: HostDraftWriter = async (targetHostSessionId: string, text: string): Promise<HostDraftWriteResult> => {
    const id = String(targetHostSessionId ?? "").trim();
    if (!id) return { ok: false, message: "没有找到目标会话，无法写入草稿" };
    let sessions: SessionsLike | undefined;
    let conversation: ConversationLike | undefined;
    let workspace: WorkspaceLike | undefined;
    try {
      sessions = getService("sessions") as SessionsLike | undefined;
      conversation = getService("conversation") as ConversationLike | undefined;
      workspace = getService("uiWorkspace") as WorkspaceLike | undefined;
    } catch {
      return { ok: false, message: "当前环境暂不支持直接写入会话草稿，请稍后重试或在目标会话中手动操作" };
    }
    const convInput = conversation?.input;
    if (!sessions || typeof sessions.retain !== "function" || !convInput || typeof convInput.requestDraftInitialization !== "function") {
      return { ok: false, message: "当前环境暂不支持直接写入会话草稿，请稍后重试或在目标会话中手动操作" };
    }
    if (!workspace || typeof workspace.openSession !== "function") {
      return { ok: false, message: "当前环境不支持切换到目标会话，请稍后重试或在目标会话中手动操作" };
    }
    let reference: ReturnType<NonNullable<SessionsLike["retain"]>> | null = null;
    try {
      // Official UiWorkspaceService.replaceMain pattern (navigation.ts):
      //   retain(id, { source, facets: { conversation: true } }) -> binding -> prepareDraft -> selection/open.
      // Do NOT await reference.ready (that waits on initial history stream open; draft init is synchronous).
      // Keep method receiver on `sessions` (never destructure method off its owner).
      reference = sessions.retain(id, { source: "controllerOperation", facets: { conversation: true } });
      let binding: unknown;
      try {
        binding = reference?.binding;
      } catch {
        binding = undefined;
      }
      if (!binding && typeof sessions.binding === "function") {
        try {
          binding = sessions.binding(id);
        } catch {
          binding = undefined;
        }
      }
      if (!binding) return { ok: false, message: "目标会话当前不可用，请确认该会话仍然存在" };
      // Keep method receiver on `convInput`: requestDraftInitialization calls this.shellFor(binding) internally
      // and checks sessions().binding(binding.sessionId) === binding (must still be retained here).
      const result = convInput.requestDraftInitialization(binding, { prompt: text, whenDraftExists: "append" });
      if (result === "blocked") {
        return { ok: false, message: "目标会话正在提交消息，输入框暂不可写入，草稿未改动，请稍后再试" };
      }
      if (result !== "applied") {
        return { ok: false, message: "目标会话当前未能写入草稿（原有草稿未改动），请稍后再试" };
      }
      // workspace.openSession synchronously calls replaceMain -> retains { source: 'mainView' } into mainReference
      // before releasing previous references, so releasing our temporary reference afterwards leaves no gap.
      try {
        workspace.openSession(id);
      } catch {
        return { ok: false, message: "已写入目标输入框草稿，但未能自动切换过去，请手动打开该会话" };
      }
      return { ok: true, via: "host", message: "已放入目标输入框草稿，未发送，确认后再发" };
    } catch {
      return { ok: false, message: "未能写入目标会话草稿（目标会话可能不在宿主列表中），请稍后重试或在目标会话中手动操作" };
    } finally {
      try {
        reference?.release?.();
      } catch {
        /* release must never throw into UI */
      }
    }
  };
  const opener: HostSessionOpener = (targetHostSessionId: string): boolean => {
    const id = String(targetHostSessionId ?? "").trim();
    if (!id) return false;
    let workspace: WorkspaceLike | undefined;
    try {
      workspace = getService("uiWorkspace") as WorkspaceLike | undefined;
    } catch {
      return false;
    }
    if (!workspace || typeof workspace.openSession !== "function") return false;
    try {
      workspace.openSession(id);
      return true;
    } catch {
      return false;
    }
  };
  openerByWriter.set(writer, opener);
  return writer;
}
