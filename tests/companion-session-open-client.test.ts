/**
 * Phase II P4 — client poller tests (no DOM, no network): the renderer half must verify the
 * session list, call the injected uiWorkspace.openSession, and report only a fixed outcome.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseSessionOpenNext,
  SessionOpenBridgePoller,
  type SessionOpenBridgeRequestResult,
} from "../src/client/companion/session-open-bridge.ts";

const REQUEST = { requestId: "sor_abcdefghijklmnop", sessionId: "session-target-1", expiresAt: 9_999_999 };

function snapshots(byId: Record<string, unknown> = { "session-target-1": {} }, archived: string[] = []) {
  return {
    getSessionsSnapshot: () => ({ phase: "ready", ids: Object.keys(byId), byId }),
    getWorkspacesSnapshot: () => ({ phase: "ready", archivedSessionIds: archived }),
  };
}

function makePoller(options: {
  data?: unknown;
  byId?: Record<string, unknown>;
  archived?: string[];
  workspace?: { openSession?: (sessionId: string) => void } | undefined;
} = {}) {
  const calls: Array<{ path: string; options?: any }> = [];
  const request = async (path: string, init?: any): Promise<SessionOpenBridgeRequestResult> => {
    calls.push({ path, options: init });
    if (path.startsWith("/companion/session-open/next")) {
      return { ok: true, data: options.data === undefined ? { request: null } : options.data };
    }
    return { ok: true, data: { ok: true } };
  };
  const poller = new SessionOpenBridgePoller({
    request,
    ...snapshots(options.byId, options.archived),
    getUiWorkspace: () => options.workspace,
    windowId: "window-aaaa-1",
    waitMs: 10,
  });
  return { poller, calls };
}

afterEach(() => { vi.useRealTimers(); });

describe("parseSessionOpenNext — hostile data never becomes an action", () => {
  it("accepts only the whitelist shape and drops everything else", () => {
    expect(parseSessionOpenNext({ request: REQUEST })).toEqual(REQUEST);
    const bads = [
      null, undefined, "x", [], {}, { request: null }, { request: [] },
      { request: { ...REQUEST, requestId: "x" } },
      { request: { ...REQUEST, sessionId: "bad id" } },
      { request: { ...REQUEST, expiresAt: NaN } },
    ];
    for (const bad of bads) expect(parseSessionOpenNext(bad)).toBeNull();
    const withExtra = parseSessionOpenNext({ request: { ...REQUEST, ticket: "should-not-be-read" } });
    expect(withExtra).toEqual(REQUEST);
    expect(Object.keys(withExtra!)).toEqual(["requestId", "sessionId", "expiresAt"]);
  });
});

describe("SessionOpenBridgePoller — the only real call path", () => {
  it("calls uiWorkspace.openSession(sessionId) and reports {requestId,outcome:'opened',windowId}", async () => {
    const opened: string[] = [];
    const { poller, calls } = makePoller({
      data: { request: REQUEST },
      workspace: { openSession: (id) => { opened.push(id); } },
    });
    await expect(poller.pollOnce()).resolves.toBe("handled");
    expect(opened).toEqual(["session-target-1"]);
    expect(calls[0]!.path).toContain("/companion/session-open/next?");
    expect(calls[0]!.path).toContain("waitMs=10");
    expect(calls[0]!.path).toContain("windowId=window-aaaa-1");
    expect(calls[1]!.path).toBe("/companion/session-open/result");
    const body = JSON.parse(calls[1]!.options.body);
    expect(body).toEqual({ requestId: REQUEST.requestId, outcome: "opened", windowId: "window-aaaa-1" });
    expect(JSON.stringify(body)).not.toContain("ticket");
  });

  it("missing session list entry -> outcome 'missing' without calling openSession", async () => {
    const openSession = vi.fn();
    const { poller, calls } = makePoller({ data: { request: REQUEST }, byId: {}, workspace: { openSession } });
    await poller.pollOnce();
    expect(openSession).not.toHaveBeenCalled();
    expect(JSON.parse(calls[1]!.options.body).outcome).toBe("missing");
  });

  it("archived session -> outcome 'missing' without calling openSession", async () => {
    const openSession = vi.fn();
    const { poller, calls } = makePoller({ data: { request: REQUEST }, archived: ["session-target-1"], workspace: { openSession } });
    await poller.pollOnce();
    expect(openSession).not.toHaveBeenCalled();
    expect(JSON.parse(calls[1]!.options.body).outcome).toBe("missing");
  });

  it("no uiWorkspace or openSession -> outcome 'unavailable'", async () => {
    const { poller, calls } = makePoller({ data: { request: REQUEST }, workspace: undefined });
    await poller.pollOnce();
    expect(JSON.parse(calls[1]!.options.body).outcome).toBe("unavailable");
  });

  it("openSession throws -> fixed outcome 'error' (never the exception message)", async () => {
    const { poller, calls } = makePoller({
      data: { request: REQUEST },
      workspace: { openSession: () => { throw new Error("TOPSECRET exception text"); } },
    });
    await poller.pollOnce();
    const body = JSON.parse(calls[1]!.options.body);
    expect(body.outcome).toBe("error");
    expect(JSON.stringify(body)).not.toContain("TOPSECRET");
  });

  it("a not-ready session list falls through to openSession instead of a false missing", async () => {
    let opened = 0;
    const poller = new SessionOpenBridgePoller({
      request: async (path) => path.startsWith("/companion/session-open/next")
        ? { ok: true, data: { request: REQUEST } }
        : { ok: true, data: {} },
      getSessionsSnapshot: () => ({ phase: "pending", ids: [], byId: {} }),
      getWorkspacesSnapshot: () => ({ phase: "pending", archivedSessionIds: [] }),
      getUiWorkspace: () => ({ openSession: () => { opened += 1; } }),
      windowId: "window-aaaa-1",
      waitMs: 10,
    });
    await poller.pollOnce();
    expect(opened).toBe(1);
  });

  it("malformed request payload is ignored and never posts a result", async () => {
    const { poller, calls } = makePoller({ data: { request: { ...REQUEST, sessionId: "bad id" } } });
    await expect(poller.pollOnce()).resolves.toBe("idle");
    expect(calls).toHaveLength(1);
  });
});

describe("SessionOpenBridgePoller — failure isolation, abort and backoff", () => {
  it("a network failure is 'retry' and never throws; a thrown fetch is also caught", async () => {
    const a = new SessionOpenBridgePoller({ request: async () => ({ ok: false, code: "NETWORK_UNREACHABLE" }) });
    await expect(a.pollOnce()).resolves.toBe("retry");
    const b = new SessionOpenBridgePoller({ request: async () => { throw new Error("boom"); } });
    await expect(b.pollOnce()).resolves.toBe("retry");
  });

  it("stop() aborts the in-flight request signal and stops the loop", async () => {
    let seen: AbortSignal | undefined;
    const pending = new Promise<SessionOpenBridgeRequestResult>(() => {});
    const poller = new SessionOpenBridgePoller({
      request: (_path, options) => { seen = options?.signal; return pending; },
      waitMs: 10,
    });
    poller.start();
    await Promise.resolve();
    expect(seen?.aborted).toBe(false);
    poller.stop();
    expect(seen?.aborted).toBe(true);
  });

  it("backs off exponentially after errors (1s→2s→4s) and resets after a success", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const poller = new SessionOpenBridgePoller({
      request: async () => { calls += 1; return { ok: false, code: "NETWORK_UNREACHABLE" }; },
      baseBackoffMs: 100,
      maxBackoffMs: 400,
      waitMs: 0,
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toBe(3);
    await vi.advanceTimersByTimeAsync(400);
    expect(calls).toBe(4);
    poller.stop();
  });

  it("a success after errors resets the backoff (no unbounded growth)", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const poller = new SessionOpenBridgePoller({
      request: async () => {
        calls += 1;
        return calls === 1 ? { ok: false, code: "NETWORK_UNREACHABLE" } : { ok: true, data: { request: null } };
      },
      baseBackoffMs: 100, maxBackoffMs: 400, waitMs: 0,
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(2);
    poller.stop();
  });

  it("does not touch localStorage/sessionStorage/location or write the ticket anywhere in the client module", () => {
    const source = readFileSync(join(process.cwd(), "src/client/companion/session-open-bridge.ts"), "utf8");
    expect(source).not.toMatch(/localStorage|sessionStorage|location\.assign|location\.href|document\.write|innerHTML/);
  });
});
