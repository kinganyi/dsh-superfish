/**
 * Sample 2 front-end aggregate entry (do not wire from App.tsx/index.tsx here — PM does that).
 *
 * PM integration:
 *   import { registerSample2 } from "./client/forward/registerSample2.ts";
 *   const dispose = registerSample2(ctx);   // calls registerSample2DeliverableActions
 *
 * Components are exported below for the shell to mount:
 *   SteeringPanel, ContextCard, QuickCreateBotModal, RuntimePicker, ForwardDialog,
 *   SelectionForwardToolbar, DeliverableActions.
 */
export * from "../steering/index.ts";
export * from "../surface-dsh/index.ts";
export * from "../bots/index.ts";
export * from "../runtime-picker/index.ts";
export * from "./index.ts";

import { registerSample2DeliverableActions, type Sample2DeliverableActionHandlers } from "./registerDeliverableActions.ts";

export function registerSample2(
  ctx: unknown,
  handlers: Sample2DeliverableActionHandlers = {},
): () => void {
  try {
    return registerSample2DeliverableActions(ctx, handlers);
  } catch {
    return () => {};
  }
}
