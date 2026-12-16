/**
 * Result of the SuperFish client's `openSession` wrapper around DSH `uiWorkspace.openSession`.
 * The wrapper never throws; it returns `{ ok: false, message }` so callers can surface a notice.
 * Legacy callers typed as `(sessionId: string) => void` may ignore the return value.
 */
export interface SessionOpenResult {
  readonly ok: boolean;
  readonly message?: string;
}

export type OpenSessionHandler = (sessionId: string) => SessionOpenResult | void;

/** Normalizes a handler return into a concrete result (`void` = legacy handler, assume success). */
export function sessionOpenFailure(result: SessionOpenResult | void | boolean): string | null {
  if (result === false) return "宿主会话不存在或已归档";
  if (result === true || result === undefined) return null;
  if (!result.ok) return result.message || "宿主会话不存在或已归档";
  return null;
}
