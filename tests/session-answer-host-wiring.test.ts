/**
 * Phase II P4-A1 host wiring — boot the real host with SUPERFISH_DESKTOP_PRESENCE=1 and follow
 * one waiting_answer from the user-questions/request waterfall through the presence snapshot
 * and POST /v1/session-answer back to the original promise.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import type { WebServerPeerLike } from "../src/host/panel-routes.ts";

type Listener = (...args: unknown[]) => unknown;
const OWNER_PEER: WebServerPeerLike = { id: "owner-peer", principal: { kind: "owner", id: "owner-42" } };
const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* */ } } });

function createFakeHostContext() {
  const handlers = new Map<string, Array<{ listener: Listener; options?: unknown }>>();
  const ctx = {
    on(event: string, listener: Listener, options?: unknown): () => void {
      const list = handlers.get(event) ?? [];
      const entry = { listener, options };
      if ((options as { prepend?: unknown } | undefined)?.prepend === true) list.unshift(entry);
      else list.push(entry);
      handlers.set(event, list);
      return () => { const i = list.indexOf(entry); if (i >= 0) list.splice(i, 1); };
    },
    get(): unknown { return undefined; },
    webServer: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  };
  const emitWaterfall = (event: string, request: unknown, terminal: () => unknown): unknown => {
    const snapshot = [...(handlers.get(event) ?? [])];
    let index = 0;
    const next = (): unknown => {
      const entry = snapshot[index]; index += 1;
      if (!entry) return terminal();
      return entry.listener(request, next);
    };
    return next();
  };
  return { ctx, emitWaterfall };
}

async function invokePanel(handler: SuperfishRuntimeHandle["panelHandler"], peer: WebServerPeerLike, url: string) {
  let status = 0; let parsed: any = null;
  const req = { method: "GET", url, headers: {} } as never;
  const res: any = { writeHead(s: number) { status = s; return this; }, setHeader() { return this; },
    end(p: unknown) { try { parsed = JSON.parse(String(p)); } catch { parsed = null; } return this; },
    on() { return this; }, once() { return this; }, off() { return this; } };
  await handler(req, res, peer);
  return { status, body: parsed };
}

async function boot(tag: string) {
  const dir = mkdtempSync(join(tmpdir(), `sf-answer-wiring-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const host = createFakeHostContext();
  const handle = applyForTest(host.ctx as never, {
    dataDir: dir, aiWorkerEnabled: false, allowUnauthenticatedLocalOwner: false,
    factoryPresetOnBoot: false, stationRelayOnBoot: false, corpusBackfillOnBoot: false,
  });
  cleanups.push(() => handle.disposeAsync());
  const deadline = Date.now() + 10_000;
  while (!handle.desktopPresence?.address && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  return { host, handle };
}

describe("host wiring — waiting_answer answerTicket ↔ original user-questions/request promise", () => {
  it("presence item has answerTicket + openTicket; 202 answer resolves the original promise exactly once and the alert becomes resolved", async () => {
    const prev = process.env.SUPERFISH_DESKTOP_PRESENCE;
    const prevPort = process.env.SUPERFISH_DESKTOP_PRESENCE_PORT;
    process.env.SUPERFISH_DESKTOP_PRESENCE = "1";
    process.env.SUPERFISH_DESKTOP_PRESENCE_PORT = "0";
    try {
      const { host, handle } = await boot("on");
      expect(handle.sessionAnswerTickets).toBeDefined();
      expect(handle.sessionAnswerGate).toBeDefined();
      const exporter = handle.desktopPresence!;
      expect(exporter.address).not.toBeNull();
      const token = (JSON.parse(readFileSync(exporter.pairingFile, "utf8")) as { token: string }).token;
      const auth = { Authorization: `Bearer ${token}` };

      let resolveOriginal!: (v: unknown) => void;
      const original = new Promise((resolve) => { resolveOriginal = resolve; });
      let terminalCalls = 0;
      const request = {
        agent: { id: "session-answer-wire-1" },
        callId: "call-answer-wire-1",
        questions: [{ id: "q_1", question: "要发布吗？", options: [{ label: "发布" }, { label: "取消" }], multiSelect: false }],
      };
      const resultPromise = host.emitWaterfall("user-questions/request", request, () => {
        terminalCalls += 1;
        return original;
      }) as Promise<unknown>;
      expect(terminalCalls).toBe(1);

      const active = handle.sessionAlerts.activeItems();
      expect(active).toHaveLength(1);
      expect(active[0]).toMatchObject({ kind: "waiting_answer", pendingRef: "call-answer-wire-1" });
      exporter.refresh();
      const snapshot = await (await fetch(`${exporter.address!.baseUrl}/v1/snapshot`, { headers: auth })).json() as any;
      const item = snapshot.items.find((i: any) => i.kind === "question");
      expect(item.answerTicket).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(item.openTicket).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(item.answerTicket).not.toBe(item.openTicket);
      expect(item.answerQuestion).toBe("要发布吗？");
      expect(item.answerOptions).toEqual(["发布", "取消"]);

      const alertsDto = await invokePanel(handle.panelHandler, OWNER_PEER, "/superfish/api/companion/session-alerts");
      expect(alertsDto.status).toBe(200);
      expect(JSON.stringify(alertsDto.body)).not.toContain(item.answerTicket);
      expect(JSON.stringify(alertsDto.body)).not.toContain("answerTicket");

      const answer = await fetch(`${exporter.address!.baseUrl}/v1/session-answer`, {
        method: "POST", headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ ticket: item.answerTicket, clientId: "desktop-pet", nonce: "nonce-answer-wire-1", choice: 1 }),
      });
      expect(answer.status).toBe(202);
      await expect(resultPromise).resolves.toEqual({ answers: [{ id: "q_1", selected: ["取消"] }] });
      await new Promise((r) => setTimeout(r, 0));
      expect(handle.sessionAlerts.activeItems()).toHaveLength(0);
      expect(handle.sessionAlerts.getAlert(active[0]!.id)?.status).toBe("resolved");
      resolveOriginal({ answers: [{ id: "q_1", selected: ["发布"] }] });

      // The same ticket is spent: resending the same nonce is a duplicate and never re-answers.
      const again = await fetch(`${exporter.address!.baseUrl}/v1/session-answer`, {
        method: "POST", headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ ticket: item.answerTicket, clientId: "desktop-pet", nonce: "nonce-answer-wire-1", choice: 1 }),
      });
      expect(again.status).toBe(202);
      expect((await again.json() as any).duplicate).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.SUPERFISH_DESKTOP_PRESENCE; else process.env.SUPERFISH_DESKTOP_PRESENCE = prev;
      if (prevPort === undefined) delete process.env.SUPERFISH_DESKTOP_PRESENCE_PORT; else process.env.SUPERFISH_DESKTOP_PRESENCE_PORT = prevPort;
    }
  }, 60_000);

  it("with the switch off: no answer store/gate and a pass-to-human request is not gated", async () => {
    const prev = process.env.SUPERFISH_DESKTOP_PRESENCE;
    delete process.env.SUPERFISH_DESKTOP_PRESENCE;
    try {
      const { host, handle } = await boot("off");
      expect(handle.sessionAnswerTickets).toBeUndefined();
      expect(handle.sessionAnswerGate).toBeUndefined();
      const original = { answers: [{ id: "q_1", selected: ["发布"] }] };
      const result = host.emitWaterfall("user-questions/request", {
        agent: { id: "session-answer-off-1" },
        questions: [{ id: "q_1", question: "要发布吗？", options: ["发布", "取消"] }],
      }, () => original);
      expect(await result).toBe(original);
    } finally {
      if (prev === undefined) delete process.env.SUPERFISH_DESKTOP_PRESENCE; else process.env.SUPERFISH_DESKTOP_PRESENCE = prev;
    }
  }, 60_000);
});
