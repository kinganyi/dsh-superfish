/**
 * DSH 0.3.0-alpha.1 `ctx.systemPrompt.context` integration for BOT shared memory (`src/host/shared-memory-context.ts`).
 *
 * Verified DSH 0.3.0-alpha.1 host contract:
 *  - `AssembleContext` carries `{ session?: { id?: string }; scope?: object; signal?: AbortSignal }`
 *    (no `context.agent`; we also accept `context.agent?.id` / `context.agent?.session?.id` for test fixtures).
 *  - `PromptContext.order` uses explicit numeric slot `520` (avoids `dsh-hive` `memory:snapshot` at `500`,
 *    and never calls `getContextOrder()` with an unregistered slot name).
 *  - `required: false`, `interpolate: false` so muting/config-off never resurrects during `refreshContext`.
 *  - Default mode `"off"` performs ZERO registrations (byte-for-byte zero interference while `dsh-hive` is active).
 */
import type { EngineForRuntime } from "../domain/engine.ts";
import { safeService, type CordisDisposerLike, type HostContextLike } from "./host-ctx.ts";

export const SHARED_MEMORY_CONTEXT_NAME = "superfish:bot-shared";
export const SHARED_MEMORY_CONTEXT_ORDER = 520;

export type SharedMemoryInjectionMode = "off" | "bot-only" | "full";

export interface SystemPromptAssembleContextLike {
  readonly session?: { readonly id?: unknown };
  readonly agent?: { readonly id?: unknown; readonly session?: { readonly id?: unknown } };
  readonly scope?: unknown;
  readonly signal?: AbortSignal;
}

export interface SystemPromptContextEntryLike {
  readonly name: string;
  readonly order: number;
  readonly required: boolean;
  readonly interpolate: boolean;
  readonly text: (context?: SystemPromptAssembleContextLike) => string;
}

export interface DshSystemPromptServiceLike {
  context?(entry: SystemPromptContextEntryLike): (() => void) | void;
}

export interface SharedMemoryLoggerLike {
  warn?(...args: unknown[]): void;
}

export interface InstallSharedMemoryContextOptions {
  readonly ctx: HostContextLike;
  readonly engine: Pick<EngineForRuntime, "getSessionByHostId" | "assembleInjectContext">;
  readonly mode?: SharedMemoryInjectionMode;
  readonly maxMemories?: number;
  readonly logger?: SharedMemoryLoggerLike | null;
}

function extractHostSessionId(context: unknown): string | null {
  if (!context || typeof context !== "object") return null;
  const rec = context as SystemPromptAssembleContextLike;
  const candidates = [rec.session?.id, rec.agent?.id, rec.agent?.session?.id];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

function normalizeMode(raw?: string): SharedMemoryInjectionMode {
  if (raw === "bot-only" || raw === "full") return raw;
  return "off";
}

export function installSharedMemoryContext(
  options: InstallSharedMemoryContextOptions,
): () => void {
  const mode = normalizeMode(options.mode);
  if (mode === "off") {
    return () => {};
  }

  const logger = options.logger ?? options.ctx.logger ?? null;
  const warn = (message: string, detail?: unknown): void => {
    try {
      if (typeof logger?.warn === "function") {
        if (detail !== undefined) logger.warn(`[dsh-superfish] ${message}`, detail);
        else logger.warn(`[dsh-superfish] ${message}`);
      }
    } catch {
      // Never allow logger errors to break prompt assembly
    }
  };

  let disposed = false;
  let activeCleanup: (() => void) | null = null;
  let injectHandle: CordisDisposerLike = undefined;

  const disposeHandle = (handle: CordisDisposerLike): void => {
    if (typeof handle === "function") {
      handle();
    } else if (handle && typeof handle === "object" && typeof handle.dispose === "function") {
      handle.dispose();
    }
  };

  const runCleanup = (): void => {
    if (!activeCleanup) return;
    const fn = activeCleanup;
    activeCleanup = null;
    try {
      fn();
    } catch {
      // ignore teardown errors
    }
  };

  const mount = (targetCtx: HostContextLike): (() => void) => {
    const systemPrompt = safeService<DshSystemPromptServiceLike>(targetCtx, "systemPrompt");
    if (!systemPrompt || typeof systemPrompt.context !== "function") {
      return () => {};
    }

    const off = systemPrompt.context({
      name: SHARED_MEMORY_CONTEXT_NAME,
      order: SHARED_MEMORY_CONTEXT_ORDER,
      required: false,
      interpolate: false,
      text(context?: SystemPromptAssembleContextLike): string {
        try {
          const hostSessionId = extractHostSessionId(context);
          if (!hostSessionId) {
            warn("shared-memory injection skipped: missing host session id in AssembleContext");
            return "";
          }

          const sessRes = options.engine.getSessionByHostId("dsh", hostSessionId);
          if (!sessRes || typeof sessRes !== "object" || !sessRes.ok) {
            warn(
              `shared-memory injection failed to lookup session ${hostSessionId}: ${
                sessRes && typeof sessRes === "object" && !sessRes.ok ? sessRes.message : "empty result"
              }`,
            );
            return "";
          }
          if (!sessRes.data) {
            // Normal unbound session (not yet registered in sf_sessions): stay quiet to avoid log noise
            return "";
          }

          const sess = sessRes.data;
          const botId = typeof sess.botId === "string" ? sess.botId.trim() : "";
          if (botId.length === 0) {
            return "";
          }

          const injectRes = options.engine.assembleInjectContext({
            botId,
            projectId: mode === "bot-only" ? null : sess.projectId,
            sessionUid: sess.sessionUid,
            mode,
            maxMemories: options.maxMemories,
          });
          if (!injectRes || typeof injectRes !== "object" || !injectRes.ok || !injectRes.data) {
            warn(
              `shared-memory injection failed for bot=${botId} session=${hostSessionId}: ${
                injectRes && typeof injectRes === "object" && !injectRes.ok ? injectRes.message : "empty bundle"
              }`,
            );
            return "";
          }

          const parts = [injectRes.data.staticPrefix, injectRes.data.dynamicContext]
            .map((part) => (typeof part === "string" ? part.trim() : ""))
            .filter((part) => part.length > 0);
          return parts.length > 0 ? parts.join("\n\n") : "";
        } catch (err) {
          warn(
            `shared-memory injection threw unexpected error: ${err instanceof Error ? err.message : String(err)}`,
          );
          return "";
        }
      },
    });

    return typeof off === "function" ? off : () => {};
  };

  if (typeof options.ctx.inject === "function") {
    injectHandle = options.ctx.inject(["systemPrompt"], (subCtx: HostContextLike) => {
      if (disposed) return;
      runCleanup();
      activeCleanup = mount(subCtx);
      if (typeof subCtx.effect === "function") {
        subCtx.effect(() => () => {
          runCleanup();
        });
      }
      return () => {
        runCleanup();
      };
    });
  } else if (safeService(options.ctx, "systemPrompt") !== null) {
    activeCleanup = mount(options.ctx);
  }

  return () => {
    disposed = true;
    runCleanup();
    if (injectHandle) {
      const h = injectHandle;
      injectHandle = undefined;
      try {
        disposeHandle(h);
      } catch {
        // ignore teardown errors
      }
    }
  };
}
