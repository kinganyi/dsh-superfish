/**
 * W2-D — one self-contained production registration entry for the host native slots.
 *
 * `registerNativeSlots(ctx)` mounts every host-native capability that previously only ran in
 * sample-preview or tests: the session context card, selection forwarding, message forwarding
 * buttons, deliverable file actions, /sf-ingest and /sf-init command views.
 *
 * Every sub-registration is isolated in try/catch: a slot absent from an older host mock is
 * simply skipped. `ctx.slots.inject` disposers and `ctx.slots.register` disposers are both
 * collected; the returned disposer is one-shot and the whole call is idempotent per ctx.
 * PM integration is one guarded call in `src/client/index.tsx`:
 *   try { registerNativeSlots(ctx); } catch { // optional slots }
 */
import { SelectionForwardSlot } from "./SelectionForwardSlot.tsx";
import { AssistantMessageForwardAction, UserMessageForwardAction } from "./MessageForwardAction.tsx";
import { registerNativeDeliverableActions } from "../forward/registerDeliverableActions.ts";
import { createHostDraftWriter, getActiveHostDraftWriter, setActiveHostDraftWriter } from "../forward/hostDraftWriter.ts";
import { ensureSelectionForwardHostMounted } from "../forward/ForwardDialogHost.tsx";
import { setForwardHostSessionContext } from "../forward/hostSessionSnapshot.ts";
import { registerOnboardingEntries } from "../onboarding/registerOnboarding.ts";
import { registerSfInitCommand } from "../onboarding/registerSfInitCommand.ts";
import { registerSessionModeMenu } from "../session-mode/index.ts";

export const NATIVE_CONTEXT_CARD_ID = "superfish-session-context-card";
export const NATIVE_SELECTION_FORWARD_ID = "superfish-selection-forward";
export const NATIVE_FORWARD_ASSISTANT_ID = "superfish-forward-assistant-message";
export const NATIVE_FORWARD_USER_ID = "superfish-forward-user-message";

export interface RegisterNativeSlotsOptions {
  readonly apiBase?: string;
}

interface SlotsLike {
  inject?: (name: string, factory: () => unknown) => unknown;
  register?: (options: Record<string, unknown>, component: unknown) => unknown;
}

type Disposer = () => void;

const activeByCtx = new WeakMap<object, Disposer>();
const calledDisposers = new WeakSet<object>();

function callDisposer(raw: unknown): Disposer | null {
  if (typeof raw !== "function") return null;
  return () => {
    // Shared one-shot guard: the same underlying disposer may arrive via several collectors.
    if (calledDisposers.has(raw as object)) return;
    calledDisposers.add(raw as object);
    try {
      (raw as () => unknown)();
    } catch {
      /* a disposer must never throw */
    }
  };
}

/**
 * W4 M2 FE O1-class leak guard: wrap the ctx handed to sub-registrars so every `slots.inject`
 * / `slots.register` disposer they obtain is captured at the moment it is created — even when
 * the sub-registrar throws halfway and never returns its local array (attemptSub then pushes
 * the captured disposers live). The shared one-shot guard prevents double-disposal.
 */
function withLiveDisposerCollector(
  ctx: object,
  collect: (raw: unknown) => void,
): unknown {
  const slots = (ctx as { slots?: SlotsLike }).slots;
  if (!slots || typeof slots !== "object") return ctx;
  const wrappedSlots = new Proxy(slots as object, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === "inject" && typeof value === "function") {
        return (name: string, factory: () => unknown) => {
          const disposer = (value as (n: string, f: () => unknown) => unknown).call(target, name, factory);
          collect(disposer);
          return disposer;
        };
      }
      if (prop === "register" && typeof value === "function") {
        return (options: Record<string, unknown>, component: unknown) => {
          const disposer = (value as (o: Record<string, unknown>, c: unknown) => unknown).call(target, options, component);
          collect(disposer);
          return disposer;
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return new Proxy(ctx, {
    get(target, prop) {
      if (prop === "slots") return wrappedSlots;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function registerNativeSlots(ctx: unknown, options: RegisterNativeSlotsOptions = {}): () => void {
  if (!ctx || typeof ctx !== "object") return () => {};
  const key = ctx as object;
  const existing = activeByCtx.get(key);
  if (existing) return existing;

  const disposers: Disposer[] = [];
  const slots = (ctx as { slots?: SlotsLike }).slots;
  // Every sub-registrar runs against a collecting view. On a halfway throw its aggregate
  // disposer never comes back, so the per-slot disposers already collected are pushed live.
  const attemptSub = (run: (subCtx: unknown) => unknown): void => {
    const collected: Disposer[] = [];
    const subCtx = withLiveDisposerCollector(ctx as object, (raw) => {
      const guarded = callDisposer(raw);
      if (guarded) collected.push(guarded);
    });
    try {
      const result = run(subCtx);
      if (typeof result === "function") disposers.push(result as Disposer);
      else for (const d of collected) disposers.push(d);
    } catch {
      for (const d of collected) disposers.push(d);
    }
  };

  // W4 M2 FE R2: the real host composer draft writer is created from the live client ctx;
  // components read it through the module-level accessor at submit time.
  let hostDraftWriter: ReturnType<typeof createHostDraftWriter> = null;
  try {
    hostDraftWriter = createHostDraftWriter(ctx);
    setActiveHostDraftWriter(hostDraftWriter);
  } catch {
    hostDraftWriter = null;
  }

  // R-05 / R-06: ensure the persistent selection-forward dialog host is mounted once for this
  // registration (torn down on dispose), and wire live host-session snapshots for target filtering.
  try {
    const disposeForwardHost = ensureSelectionForwardHostMounted();
    if (typeof disposeForwardHost === "function") disposers.push(disposeForwardHost);
  } catch {
    /* optional DOM host */
  }
  try {
    const clearForwardHostSessionContext = setForwardHostSessionContext(ctx);
    if (typeof clearForwardHostSessionContext === "function") disposers.push(clearForwardHostSessionContext);
  } catch {
    /* optional live host snapshot service */
  }

  const addSlot = (slotName: string, registerOptions: Record<string, unknown>, component: unknown): void => {
    if (!slots || typeof slots.inject !== "function") return;
    try {
      let innerResult: unknown;
      const outer = slots.inject(slotName, () => {
        try {
          if (typeof slots.register !== "function") return undefined;
          innerResult = slots.register(registerOptions, component);
          return innerResult;
        } catch {
          return undefined;
        }
      });
      const disposer = callDisposer(outer);
      if (disposer) disposers.push(disposer);
      else {
        const innerDisposer = callDisposer(innerResult);
        if (innerDisposer) disposers.push(innerDisposer);
      }
    } catch {
      /* single seat missing must not block the rest */
    }
  };

  // 1. conversation.session.panel.section（会话上下文卡）按 owner IN-2026-12-28-006 暂时隐藏：
  // 内容尚未经过设计打磨（且当前会报「会话上下文读取失败」），组件源码保留备重新设计后再恢复注册。

  // 2. conversation.chat.selection-actions — the floating selection pill's "转发这段".
  addSlot(
    "conversation.chat.selection-actions",
    { name: "conversation.chat.selection-actions", id: NATIVE_SELECTION_FORWARD_ID, order: 40, label: () => "转发文本" },
    SelectionForwardSlot,
  );

  // 3. Message-level forwarding buttons (fresh ids; the existing superfish-case-tag order 30 stays).
  addSlot(
    "conversation.chat.assistant-actions",
    { name: "conversation.chat.assistant-actions", id: NATIVE_FORWARD_ASSISTANT_ID, order: 40, label: () => "转发消息" },
    AssistantMessageForwardAction,
  );
  addSlot(
    "conversation.chat.user-actions",
    { name: "conversation.chat.user-actions", id: NATIVE_FORWARD_USER_ID, order: 40, label: () => "转发消息" },
    UserMessageForwardAction,
  );

  // 4. Official deliverable file actions — both slots, ids per the slot matrix (order 60).
  try {
    const disposeDeliverables = registerNativeDeliverableActions(ctx);
    if (typeof disposeDeliverables === "function") disposers.push(disposeDeliverables);
  } catch {
    /* the official ui-deliverables package is optional */
  }

  // 5. /sf-ingest safe subset: commandview key sf-ingest + commandUi sf-ingest + dock cards.
  attemptSub((subCtx) => registerOnboardingEntries(subCtx as never, { apiBase: options.apiBase }));

  // 6. /sf-init command + its commandview key sf-init + wizard host.
  attemptSub((subCtx) => registerSfInitCommand(subCtx as never, { apiBase: options.apiBase }));
  attemptSub((subCtx) => registerSessionModeMenu(subCtx as never));

  let disposed = false;
  const dispose: Disposer = () => {
    if (disposed) return;
    disposed = true;
    for (const d of [...disposers].reverse()) {
      try {
        d();
      } catch {
        /* keep disposing the rest */
      }
    }
    disposers.length = 0;
    if (getActiveHostDraftWriter() === hostDraftWriter) setActiveHostDraftWriter(null);
    activeByCtx.delete(key);
  };
  activeByCtx.set(key, dispose);
  return dispose;
}

export { SessionContextCardSlot } from "./SessionContextCardSlot.tsx";
export { SelectionForwardSlot } from "./SelectionForwardSlot.tsx";
export { AssistantMessageForwardAction, UserMessageForwardAction, readMessageTextFromChatSnapshot } from "./MessageForwardAction.tsx";
export { resetNativeSessionLinkCache } from "./sessionLink.ts";
