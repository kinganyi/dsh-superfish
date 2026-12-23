/**
 * Phase II P4 — DSH renderer half of the session-open bridge.
 *
 * The client plugin runs this small, non-blocking long-poll loop in the owner page: it asks the
 * owner-only `GET /superfish/api/companion/session-open/next` for at most one pending request,
 * re-checks that the target is a listed, non-archived DSH session, calls the existing
 * `uiWorkspace.openSession(sessionId)` wrapper, and posts exactly one fixed outcome back.
 *
 * Safety: the request arrives without any ticket (the ticket died at Host redemption); no
 * ticket or browser storage is written here. The loop is abortable, backs off on every
 * failed request, and never lets an exception escape as an unhandled rejection.
 */
import { isSafeHostSessionId } from "../../domain/session-alert-view.ts";
import { fetchSuperfish, type FetchSuperfishInit } from "../api.ts";

export const SESSION_OPEN_NEXT_PATH = "/companion/session-open/next";
export const SESSION_OPEN_RESULT_PATH = "/companion/session-open/result";
export const SESSION_OPEN_OUTCOMES = Object.freeze(["opened", "missing", "unavailable", "error"] as const);
export type SessionOpenBridgeOutcome = (typeof SESSION_OPEN_OUTCOMES)[number];

export interface SessionOpenRequestDto {
  readonly requestId: string;
  readonly sessionId: string;
  readonly expiresAt: number;
}

export interface SessionOpenBridgeRequestResult {
  readonly ok: boolean;
  readonly data?: unknown;
  readonly code?: string;
  readonly message?: string;
}

export interface SessionOpenBridgeRequestOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}

export type SessionOpenBridgeRequest = (
  path: string,
  options?: SessionOpenBridgeRequestOptions,
) => Promise<SessionOpenBridgeRequestResult>;

export interface SessionOpenWorkspaceLike {
  openSession?(sessionId: string): void;
}

export interface SessionOpenBridgePollerDeps {
  /** Test seam: by default wraps the existing fetchSuperfish client. */
  readonly request?: SessionOpenBridgeRequest;
  readonly getUiWorkspace?: () => SessionOpenWorkspaceLike | undefined;
  readonly getSessionsSnapshot?: () => unknown;
  readonly getWorkspacesSnapshot?: () => unknown;
  readonly isDocumentHidden?: () => boolean;
  readonly windowId?: string;
  readonly waitMs?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly resultTimeoutMs?: number;
}

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const DEFAULT_WAIT_MS = 20_000;
const DEFAULT_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Validate the owner route's envelope down to the one request shape we accept. */
export function parseSessionOpenNext(data: unknown): SessionOpenRequestDto | null {
  if (!isRecord(data)) return null;
  const request = data.request;
  if (!isRecord(request)) return null;
  const requestId = request.requestId;
  const sessionId = request.sessionId;
  const expiresAt = request.expiresAt;
  if (typeof requestId !== "string" || !REQUEST_ID_RE.test(requestId)) return null;
  if (!isSafeHostSessionId(sessionId)) return null;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return null;
  return Object.freeze({ requestId, sessionId, expiresAt });
}

/** Build a per-page-load window id (kept in a module local only — never in storage or the URL). */
export function createSessionOpenWindowId(): string {
  try {
    const cryptoApi = globalThis.crypto as { randomUUID?: () => string } | undefined;
    if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
      return `win_${cryptoApi.randomUUID().replace(/-/g, "")}`;
    }
  } catch {
    // fall through to Math.random
  }
  return `win_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

export class SessionOpenBridgePoller {
  private readonly deps: SessionOpenBridgePollerDeps;
  private readonly request: SessionOpenBridgeRequest;
  private readonly windowId: string;
  private readonly waitMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly resultTimeoutMs: number;
  private readonly abortController = new AbortController();
  private started = false;
  private loopPromise: Promise<void> | null = null;

  constructor(deps: SessionOpenBridgePollerDeps = {}) {
    this.deps = deps;
    this.request = deps.request ?? defaultSessionOpenRequest();
    this.windowId = deps.windowId ?? createSessionOpenWindowId();
    this.waitMs = Math.max(0, Math.min(25_000, Math.trunc(deps.waitMs ?? DEFAULT_WAIT_MS)));
    this.baseBackoffMs = Math.max(1, deps.baseBackoffMs ?? DEFAULT_BACKOFF_MS);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, deps.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    this.resultTimeoutMs = deps.resultTimeoutMs ?? 10_000;
  }

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  get currentWindowId(): string {
    return this.windowId;
  }

  /** Start one non-blocking loop; safe to call once. Returns immediately. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.loopPromise = this.runLoop().catch(() => undefined);
  }

  stop(): void {
    this.started = false;
    if (!this.abortController.signal.aborted) this.abortController.abort();
  }

  /** One poll turn — exposed for deterministic tests and for the loop. */
  async pollOnce(): Promise<"handled" | "idle" | "retry"> {
    if (this.abortController.signal.aborted) return "idle";
    const query = new URLSearchParams({ waitMs: String(this.waitMs), windowId: this.windowId }).toString();
    let result: SessionOpenBridgeRequestResult;
    try {
      result = await this.request(`${SESSION_OPEN_NEXT_PATH}?${query}`, {
        signal: this.abortController.signal,
        timeoutMs: this.waitMs + 8_000,
      });
    } catch {
      return "retry";
    }
    if (!result.ok) return result.code === "ABORTED" ? "idle" : "retry";
    const request = parseSessionOpenNext(result.data);
    if (request === null) return "idle";
    await this.handleRequest(request);
    return "handled";
  }

  private async runLoop(): Promise<void> {
    let backoff = this.baseBackoffMs;
    while (!this.abortController.signal.aborted) {
      if (this.deps.isDocumentHidden?.() === true) {
        await this.abortableDelay(1_000);
        continue;
      }
      let outcome: "handled" | "idle" | "retry" = "retry";
      try {
        outcome = await this.pollOnce();
      } catch {
        outcome = "retry";
      }
      if (this.abortController.signal.aborted) break;
      if (outcome === "retry") {
        await this.abortableDelay(backoff);
        backoff = Math.min(this.maxBackoffMs, Math.max(1, backoff * 2));
      } else {
        backoff = this.baseBackoffMs;
        if (outcome === "idle") await this.abortableDelay(250);
      }
    }
  }

  private async handleRequest(request: SessionOpenRequestDto): Promise<void> {
    let outcome: SessionOpenBridgeOutcome = "error";
    try {
      const classification = this.classifySession(request.sessionId);
      if (classification === "missing") {
        outcome = "missing";
      } else if (classification === "unavailable") {
        outcome = "unavailable";
      } else {
        const workspace = this.deps.getUiWorkspace?.();
        if (!workspace || typeof workspace.openSession !== "function") {
          outcome = "unavailable";
        } else {
          try {
            workspace.openSession(request.sessionId);
            outcome = "opened";
          } catch {
            outcome = "error";
          }
        }
      }
    } catch {
      outcome = "error";
    }
    try {
      await this.request(SESSION_OPEN_RESULT_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ requestId: request.requestId, outcome, windowId: this.windowId }),
        timeoutMs: this.resultTimeoutMs,
        signal: this.abortController.signal,
      });
    } catch {
      // A failed report is not retried; the host times the request out safely.
    }
  }

  private classifySession(sessionId: string): "present" | "missing" | "unavailable" | "unknown" {
    let sessions: unknown;
    try {
      sessions = this.deps.getSessionsSnapshot?.();
    } catch {
      sessions = undefined;
    }
    if (isRecord(sessions)) {
      if (sessions.phase === "ready" && isRecord(sessions.byId)) {
        const listed = Object.prototype.hasOwnProperty.call(sessions.byId, sessionId);
        if (!listed) return "missing";
        let workspaces: unknown;
        try {
          workspaces = this.deps.getWorkspacesSnapshot?.();
        } catch {
          workspaces = undefined;
        }
        if (isRecord(workspaces) && Array.isArray(workspaces.archivedSessionIds) && workspaces.archivedSessionIds.includes(sessionId)) {
          return "missing";
        }
        return "present";
      }
    }
    let workspaces: unknown;
    try {
      workspaces = this.deps.getWorkspacesSnapshot?.();
    } catch {
      workspaces = undefined;
    }
    if (isRecord(workspaces) && Array.isArray(workspaces.archivedSessionIds) && workspaces.archivedSessionIds.includes(sessionId)) {
      return "missing";
    }
    // If list snapshots are absent or not ready (an older DSH), go on and let openSession
    // decide; absence is not evidence the session is missing.
    return "unknown";
  }

  private abortableDelay(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this.abortController.signal.aborted) {
        resolve();
        return;
      }
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.abortController.signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      (timer as { unref?: () => void }).unref?.();
      this.abortController.signal.addEventListener("abort", finish, { once: true });
    });
  }
}

function defaultSessionOpenRequest(): SessionOpenBridgeRequest {
  return async (path, options) => {
    const result = await fetchSuperfish<unknown>(path, options as FetchSuperfishInit);
    if (result.ok) return { ok: true, data: result.data };
    return { ok: false, code: result.code, message: result.message };
  };
}

export interface SessionOpenBridgeClientContext {
  get?(name: string): unknown;
  effect?(callback: () => (() => void) | void, label?: string): unknown;
}

/**
 * Wire the poller at the client plugin entry (called from `src/client/index.tsx`). Looks up the
 * optional DSH services lazily, every time — a missing service never blocks panel activation.
 * Returns the disposer (also suitable for `ctx.effect`).
 */
export function startSessionOpenBridge(ctx: SessionOpenBridgeClientContext): () => void {
  const safeGet = (name: string): unknown => {
    try {
      return typeof ctx.get === "function" ? ctx.get(name) : undefined;
    } catch {
      return undefined;
    }
  };
  const poller = new SessionOpenBridgePoller({
    request: defaultSessionOpenRequest(),
    getUiWorkspace: () => safeGet("uiWorkspace") as SessionOpenWorkspaceLike | undefined,
    getSessionsSnapshot: () => {
      const sessions = safeGet("sessions") as { list?: { getSnapshot?: () => unknown } } | undefined;
      try {
        return sessions?.list?.getSnapshot?.();
      } catch {
        return undefined;
      }
    },
    getWorkspacesSnapshot: () => {
      const workspaces = safeGet("workspaces") as { list?: { getSnapshot?: () => unknown } } | undefined;
      try {
        return workspaces?.list?.getSnapshot?.();
      } catch {
        return undefined;
      }
    },
    isDocumentHidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
  });
  poller.start();
  return () => poller.stop();
}
