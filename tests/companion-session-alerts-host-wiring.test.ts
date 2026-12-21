/**
 * Phase II P4 host wiring: the main-panel session-alerts route reads the host's single
 * existing `DshSessionAlerts` instance (the same tracker the desktop-presence exporter uses),
 * with no second tracker and no dependency on Companion V2. No real DSH runtime/GUI/model is
 * involved; the host is booted in an isolated temp dataDir with a fake Cordis context.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import type { PanelRequestHandler, WebServerPeerLike } from "../src/host/panel-routes.ts";

const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer-1", principal: { kind: "pet", id: "pet-1" } };
const PATH = "/superfish/api/companion/session-alerts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    try { await cleanups.pop()!(); } catch { /* best effort */ }
  }
});

type Listener = (...args: unknown[]) => unknown;

function createFakeHostContext() {
  const handlers = new Map<string, Array<{ listener: Listener; options?: unknown }>>();
  const ctx = {
    on(event: string, listener: Listener, options?: unknown): () => void {
      const list = handlers.get(event) ?? [];
      const entry = { listener, options };
      list.push(entry);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event) ?? [];
        const index = current.indexOf(entry);
        if (index >= 0) current.splice(index, 1);
      };
    },
    get(): unknown { return undefined; },
    webServer: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  };
  return { ctx, handlers };
}

interface PanelResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: any;
}

async function invokePanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method = "GET",
  url = PATH,
): Promise<PanelResponse> {
  const result = { status: 0, headers: {} as Record<string, string>, body: null as any };
  const req = { method, url, headers: {} } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number, headers: Record<string, string> = {}) {
      result.status = status;
      result.headers = Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]),
      );
      return this;
    },
    setHeader(key: string, value: unknown) { result.headers[key.toLowerCase()] = String(value); },
    end(payload: unknown) {
      try { result.body = JSON.parse(typeof payload === "string" ? payload : String(payload ?? "")); }
      catch { result.body = null; }
      return this;
    },
    on() { return this; },
    once() { return this; },
    off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

function bootHost(tag: string) {
  const dir = mkdtempSync(join(tmpdir(), `sf-panel-alerts-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const host = createFakeHostContext();
  const handle = applyForTest(host.ctx as never, {
    dataDir: dir,
    aiWorkerEnabled: false,
    allowUnauthenticatedLocalOwner: false,
    factoryPresetOnBoot: false,
    stationRelayOnBoot: false,
    corpusBackfillOnBoot: false,
  });
  cleanups.push(async () => { try { await handle.disposeAsync(); } catch { /* best effort */ } });
  return { handle, handlers: host.handlers };
}

describe("Host wiring — panel session alerts use the existing live tracker", () => {
  it("serves the same DshSessionAlerts instance the runtime exposes (live changes reflected), owner-gated and read-only", async () => {
    const previous = process.env.SUPERFISH_DESKTOP_PRESENCE;
    delete process.env.SUPERFISH_DESKTOP_PRESENCE;
    try {
      const { handle } = bootHost("live");
      // Companion V2 and desktop presence are not enabled here; the tracker instance still exists.
      expect(handle.desktopPresence).toBeUndefined();
      expect(handle.companionCoreMemory).toBeUndefined();
      expect(handle.sessionAlerts.activeItems()).toEqual([]);
      const initial = await invokePanel(handle.panelHandler, OWNER_PEER);
      expect(initial.status).toBe(200);
      expect(initial.body.data).toEqual([]);

      // Seed the tracker through its real public collector, exactly as the collector would.
      handle.sessionAlerts.onTurnEnd({
        sessionId: "session-wire-1", turn: 1, title: "宿主接线提醒",
        cwd: "C:\\TOPSECRET_WIRE_CWD", reason: { kind: "completed" },
      });
      const afterCompleted = await invokePanel(handle.panelHandler, OWNER_PEER);
      expect(afterCompleted.status).toBe(200);
      expect(afterCompleted.body.data).toHaveLength(1);
      expect(afterCompleted.body.data[0]).toMatchObject({
        kind: "completed", hostSessionId: "session-wire-1", title: "宿主接线提醒",
        priority: 50, revision: 1,
      });
      expect(JSON.stringify(afterCompleted.body)).not.toContain("TOPSECRET_WIRE_CWD");
      expect(Object.keys(afterCompleted.body.data[0]).sort()).toEqual(
        ["createdAt", "hostSessionId", "id", "kind", "priority", "revision", "title", "updatedAt"],
      );

      // The route reads the same live object: a waiting approval appears immediately and
      // resolving it later removes it from the active projection.
      handle.sessionAlerts.onApprovalRequest({
        sessionId: "session-wire-2", callId: "call-wire-2", title: "等待审批的会话", toolName: "bash",
      });
      const withApproval = await invokePanel(handle.panelHandler, OWNER_PEER);
      expect(withApproval.body.data.map((item: { hostSessionId: string }) => item.hostSessionId)).toEqual([
        "session-wire-2", "session-wire-1",
      ]);
      expect(handle.sessionAlerts.size).toBe(2);
      expect(handle.sessionAlerts.resolvePending("waiting_approval", "call-wire-2")).toBe(true);
      const afterResolve = await invokePanel(handle.panelHandler, OWNER_PEER);
      expect(afterResolve.body.data.map((item: { hostSessionId: string }) => item.hostSessionId)).toEqual(["session-wire-1"]);
      expect(handle.sessionAlerts.size).toBe(2); // tombstone remains internal, never exported

      // Non-owner callers get 403 and cause no reads/mutations.
      const before = JSON.stringify(handle.sessionAlerts.activeItems());
      const denied = await invokePanel(handle.panelHandler, PET_PEER);
      expect(denied.status).toBe(403);
      expect(denied.body).toMatchObject({ ok: false, data: null, error: { code: "OWNER_REQUIRED" } });
      expect(JSON.stringify(handle.sessionAlerts.activeItems())).toBe(before);
      const noPeer = await invokePanel(handle.panelHandler, undefined);
      expect(noPeer.status).toBe(403);
      expect(JSON.stringify(handle.sessionAlerts.activeItems())).toBe(before);
    } finally {
      if (previous === undefined) delete process.env.SUPERFISH_DESKTOP_PRESENCE;
      else process.env.SUPERFISH_DESKTOP_PRESENCE = previous;
    }
  }, 45_000);

  it("default boot without the collector: route is owner-only and returns [] without registering extra alert hooks", async () => {
    const previous = process.env.SUPERFISH_DESKTOP_PRESENCE;
    delete process.env.SUPERFISH_DESKTOP_PRESENCE;
    try {
      const { handle, handlers } = bootHost("default");
      expect(handle.desktopPresence).toBeUndefined();
      expect(handle.sessionAlerts.size).toBe(0);
      const globalHooks = (event: string): number => (handlers.get(event) ?? []).filter(
        (entry) => (entry.options as { readonly global?: unknown } | undefined)?.global === true,
      ).length;
      expect(globalHooks("session/event")).toBe(0);
      expect(globalHooks("agent/error")).toBe(0);
      expect(globalHooks("approval/request")).toBe(0);
      expect(globalHooks("session/disposed")).toBe(0);
      const owner = await invokePanel(handle.panelHandler, OWNER_PEER);
      expect(owner.status).toBe(200);
      expect(owner.body.data).toEqual([]);
      expect(owner.headers["cache-control"]).toContain("no-store");
      expect(owner.headers["x-content-type-options"]).toBe("nosniff");
      const pet = await invokePanel(handle.panelHandler, PET_PEER);
      expect(pet.status).toBe(403);
      expect(handle.sessionAlerts.size).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.SUPERFISH_DESKTOP_PRESENCE;
      else process.env.SUPERFISH_DESKTOP_PRESENCE = previous;
    }
  }, 45_000);
});
