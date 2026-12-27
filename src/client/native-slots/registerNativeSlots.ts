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
import { SessionContextCardSlot } from "./SessionContextCardSlot.tsx";
import { SelectionForwardSlot } from "./SelectionForwardSlot.tsx";
import { AssistantMessageForwardAction, UserMessageForwardAction } from "./MessageForwardAction.tsx";
import { registerNativeDeliverableActions } from "../forward/registerDeliverableActions.ts";
import { registerOnboardingEntries } from "../onboarding/registerOnboarding.ts";
import { registerSfInitCommand } from "../onboarding/registerSfInitCommand.ts";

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

function callDisposer(raw: unknown): Disposer | null {
  if (typeof raw !== "function") return null;
  return () => {
    try {
      (raw as () => unknown)();
    } catch {
      /* a disposer must never throw */
    }
  };
}

export function registerNativeSlots(ctx: unknown, options: RegisterNativeSlotsOptions = {}): () => void {
  if (!ctx || typeof ctx !== "object") return () => {};
  const key = ctx as object;
  const existing = activeByCtx.get(key);
  if (existing) return existing;

  const disposers: Disposer[] = [];
  const slots = (ctx as { slots?: SlotsLike }).slots;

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

  // 1. conversation.session.panel.section — co-exists with the untouched L1 "superfish-context" (order 40).
  addSlot(
    "conversation.session.panel.section",
    { name: "conversation.session.panel.section", id: NATIVE_CONTEXT_CARD_ID, order: 42, label: () => "会话上下文卡" },
    SessionContextCardSlot,
  );

  // 2. conversation.chat.selection-actions — the floating selection pill's "转发这段".
  addSlot(
    "conversation.chat.selection-actions",
    { name: "conversation.chat.selection-actions", id: NATIVE_SELECTION_FORWARD_ID, order: 40, label: () => "转发这段" },
    SelectionForwardSlot,
  );

  // 3. Message-level forwarding buttons (fresh ids; the existing superfish-case-tag order 30 stays).
  addSlot(
    "conversation.chat.assistant-actions",
    { name: "conversation.chat.assistant-actions", id: NATIVE_FORWARD_ASSISTANT_ID, order: 40, label: () => "转发" },
    AssistantMessageForwardAction,
  );
  addSlot(
    "conversation.chat.user-actions",
    { name: "conversation.chat.user-actions", id: NATIVE_FORWARD_USER_ID, order: 40, label: () => "转发" },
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
  try {
    const disposeOnboarding = registerOnboardingEntries(ctx, { apiBase: options.apiBase });
    if (typeof disposeOnboarding === "function") disposers.push(disposeOnboarding);
  } catch {
    /* onboarding seats optional */
  }

  // 6. /sf-init command + its commandview key sf-init + wizard host.
  try {
    const disposeSfInit = registerSfInitCommand(ctx, { apiBase: options.apiBase });
    if (typeof disposeSfInit === "function") disposers.push(disposeSfInit);
  } catch {
    /* sf-init seats optional */
  }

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
    activeByCtx.delete(key);
  };
  activeByCtx.set(key, dispose);
  return dispose;
}

export { SessionContextCardSlot } from "./SessionContextCardSlot.tsx";
export { SelectionForwardSlot } from "./SelectionForwardSlot.tsx";
export { AssistantMessageForwardAction, UserMessageForwardAction, readMessageTextFromChatSnapshot } from "./MessageForwardAction.tsx";
export { resetNativeSessionLinkCache } from "./sessionLink.ts";
