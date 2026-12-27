/**
 * W24 W2-A — SyncChannel public entry.
 *
 * PM wiring (one line in `src/client/index.tsx`, inside `apply(ctx)`):
 *   import { registerSyncChannel } from "./sync/index.ts";
 *   registerSyncChannel(ctx);
 *
 * `registerSyncChannel` starts the process-wide singleton and registers its disposer via
 * `ctx.effect` when available (otherwise returns a disposer the caller may store).
 */
import { createSyncChannel, type SyncChannel, type SyncChannelDeps } from "./SyncChannel.ts";

export * from "./SyncChannel.ts";

let syncSingleton: SyncChannel | null = null;
/** Number of live registerSyncChannel() callers sharing the process-wide singleton. */
let syncRefCount = 0;

/** Process-wide shared SyncChannel singleton (created on first use). */
export function getSyncChannel(deps?: SyncChannelDeps): SyncChannel {
  if (syncSingleton === null) syncSingleton = createSyncChannel(deps);
  return syncSingleton;
}

/** Test-only: stop and drop the shared singleton. */
export function resetSyncChannelForTests(): void {
  syncSingleton?.stop();
  syncSingleton = null;
  syncRefCount = 0;
}

/**
 * Host Cordis client context entry. Starts the shared channel and binds cleanup to
 * `ctx.effect` when the context provides it; returns an idempotent disposer either way.
 */
export function registerSyncChannel(ctx: unknown, deps?: SyncChannelDeps): () => void {
  const channel = getSyncChannel(deps);
  syncRefCount += 1;
  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    // Each register call owns one reference. Only the last release stops the shared loop:
    // HMR can activate the next context before the old effect disposer runs.
    syncRefCount = Math.max(0, syncRefCount - 1);
    if (syncRefCount === 0) channel.stop();
  };

  const host = ctx as { effect?: (callback: () => (() => void) | void, name?: string) => unknown } | null | undefined;
  if (host && typeof host.effect === "function") {
    try {
      host.effect(() => {
        channel.start();
        return dispose;
      }, "dsh-superfish: sync channel");
      return dispose;
    } catch {
      // Fall through to direct start below.
    }
  }
  channel.start();
  return dispose;
}
