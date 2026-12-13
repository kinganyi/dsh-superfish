/**
 * Safe DSH 0.3.0-alpha.1 Cordis context service access, lifecycle mounting & host path primitives.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  readArchivedSessionSet,
  type WorkspaceRegistryArchivedLike,
} from "../app/host-session-identity.ts";

export { readArchivedSessionSet, type WorkspaceRegistryArchivedLike };

export type CordisDisposerLike = (() => void) | { readonly dispose?: () => void } | void;

export interface HostContextLike {
  get?(name: string): unknown;
  effect?(fn: () => void | (() => void | Promise<void>), label?: string): CordisDisposerLike;
  inject?(
    deps: readonly string[],
    callback: (subCtx: HostContextLike) => void | (() => void),
  ): CordisDisposerLike;
  on?(event: string, listener: (...args: unknown[]) => unknown, options?: unknown): () => void;
  logger?: {
    info?(...args: unknown[]): void;
    warn?(...args: unknown[]): void;
    error?(...args: unknown[]): void;
  };
  [key: string]: unknown;
}

export const DIAGNOSTIC_SERVICES = [
  "agents",
  "sessions",
  "sessionController",
  "tools",
  "systemPrompt",
  "skills",
  "sessionQuery",
  "actionCards",
  "userQuestions",
  "webServer",
  "settings",
  "llm",
  "agentDefaultModel",
] as const;

export type DiagnosticServiceName = (typeof DIAGNOSTIC_SERVICES)[number];

export interface ServiceProbeEntry {
  readonly name: DiagnosticServiceName;
  readonly present: boolean;
}

export function safeService<T = Record<string, unknown>>(
  ctx: HostContextLike,
  name: string,
): T | null {
  try {
    const viaGet = typeof ctx.get === "function" ? ctx.get(name) : undefined;
    if (viaGet !== undefined && viaGet !== null) return viaGet as T;
    const direct = ctx[name];
    if (direct !== undefined && direct !== null) return direct as T;
    return null;
  } catch {
    return null;
  }
}

export function probeService(ctx: HostContextLike, name: DiagnosticServiceName): ServiceProbeEntry {
  return {
    name,
    present: safeService(ctx, name) !== null,
  };
}

export function serviceSnapshot(ctx: HostContextLike): readonly ServiceProbeEntry[] {
  return DIAGNOSTIC_SERVICES.map((name) => probeService(ctx, name));
}

/**
 * Disposes either a callable disposer function or a Cordis `ForkScope`-like `{ dispose() }` handle.
 */
export function disposeCordisHandle(handle: CordisDisposerLike): void {
  if (typeof handle === "function") {
    handle();
  } else if (handle && typeof handle === "object" && typeof handle.dispose === "function") {
    handle.dispose();
  }
}

/**
 * Progressively mounts an optional Cordis service via `ctx.inject([serviceName], ...)` with
 * dual cleanup (`subCtx.effect` + `ForkScope.dispose` + master disposer), falling back to
 * immediate mount when `ctx.inject` is unavailable (e.g. lightweight unit test contexts).
 */
export function mountOptionalService(
  ctx: HostContextLike,
  serviceName: string,
  mount: (targetCtx: HostContextLike) => () => void,
  isDisposed?: () => boolean,
): () => void {
  let localDisposed = false;
  const checkDisposed = (): boolean => localDisposed || (isDisposed ? isDisposed() : false);
  let activeCleanup: (() => void) | null = null;
  let injectHandle: CordisDisposerLike = undefined;

  const runCleanup = (): void => {
    if (activeCleanup) {
      const fn = activeCleanup;
      activeCleanup = null;
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
  };

  if (typeof ctx.inject === "function") {
    injectHandle = ctx.inject([serviceName], (subCtx: HostContextLike) => {
      if (checkDisposed()) return;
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
  } else if (safeService(ctx, serviceName) !== null) {
    activeCleanup = mount(ctx);
  }

  return () => {
    localDisposed = true;
    runCleanup();
    if (injectHandle) {
      const h = injectHandle;
      injectHandle = undefined;
      try {
        disposeCordisHandle(h);
      } catch {
        /* ignore */
      }
    }
  };
}

/**
 * Resolves the canonical DSH home directory:
 *  1. `process.env.DSH_HOME` (resolved)
 *  2. `realpathSync(join(homedir(), ".dsh"))` (follows Windows NTFS junctions)
 *  3. fallback `join(homedir(), ".dsh")`
 */
export function resolveDshHomeDir(): string {
  const envHome = process.env.DSH_HOME;
  if (typeof envHome === "string" && envHome.trim().length > 0) {
    return resolve(envHome.trim());
  }
  const defaultDir = join(homedir(), ".dsh");
  try {
    const realDshDir = realpathSync(defaultDir);
    if (realDshDir) return realDshDir;
  } catch {
    /* `~/.dsh` absent or unreadable; fall back to default homedir/.dsh */
  }
  return defaultDir;
}
