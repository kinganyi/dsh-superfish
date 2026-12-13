/**
 * Safe DSH 0.3.0-alpha.1 Cordis context service access & diagnostics.
 */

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
