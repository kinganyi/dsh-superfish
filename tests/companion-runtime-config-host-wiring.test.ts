/**
 * Host wiring for the owner-facing full runtime-config route: it is always mounted (even with no
 * companion-v2.json), saving maps to the real dataDir file, and the running handle does NOT hot
 * swap Companion V2 — reloadRequired stays true until a fresh boot reads the saved file.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PanelRequestHandler } from "../src/host/panel-routes.ts";
import type { WebServerPeerLike } from "../src/host/route-helpers.ts";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";

const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const RUNTIME_CONFIG_PATH = "/superfish/api/companion/tool-capabilities/runtime-config";
const TOOL_LOOP_CONFIG_PATH = "/superfish/api/companion/tool-capabilities/tool-loop-config";
const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-runtime-config-host-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function hostContext() {
  const llmCalls: unknown[] = [];
  const ctx = {
    on(): () => void { return () => {}; },
    get(): unknown { return undefined; },
    logger: { info() {}, warn() {}, error() {} },
    llm: {
      async *stream(args: unknown) {
        llmCalls.push(args);
        yield { type: "text-delta", delta: JSON.stringify({ text: "ok" }) };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: "test", model: "one" }) },
  };
  return { ctx, llmCalls };
}

interface PanelResponse {
  status: number;
  headers: Record<string, string>;
  body: any;
  text: string;
}

async function invokePanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
  body?: unknown,
): Promise<PanelResponse> {
  const result: PanelResponse = { status: 0, headers: {}, body: null, text: "" };
  const req = { method, url, headers: {}, ...(body !== undefined ? { body } : {}) } as never;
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
      result.text = typeof payload === "string" ? payload : String(payload ?? "");
      try { result.body = JSON.parse(result.text); } catch { result.body = null; }
      return this;
    },
    on() { return this; }, once() { return this; }, off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

function boot(dir: string): { handle: SuperfishRuntimeHandle; llmCalls: unknown[] } {
  const host = hostContext();
  const handle = applyForTest(host.ctx as never, {
    dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
  });
  return { handle, llmCalls: host.llmCalls };
}

const SAVE_BODY = {
  enabled: true,
  attempt: true,
  confirm: true,
  context: {
    inputWindowTokens: 8192,
    outputReserveTokens: 1024,
    safetyMarginTokens: 256,
    toolSchemaReserveTokens: 512,
    stream: true,
    windowSource: "host-wiring:runtime-config",
  },
};

describe("Host runtime-config route wiring — default off, no hot swap", () => {
  it("RH01: default boot (no companion-v2.json) mounts GET as editable/missing and leaves files + V2 objects untouched", async () => {
    const dir = tempDir("off");
    const { handle, llmCalls } = boot(dir);
    try {
      expect(handle.companionCapabilityRegistry).toBeUndefined();
      expect(handle.companionToolLoop).toBeUndefined();
      const res = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", RUNTIME_CONFIG_PATH);
      expect(res.status).toBe(200);
      expect(res.body.data.state).toBe("missing");
      expect(res.body.data.editable).toBe(true);
      expect(res.body.data.enabled).toBe(false);
      expect(existsSync(join(dir, "companion-v2.json"))).toBe(false);
      // The pre-existing tool-loop switch is unchanged: it stays UNAVAILABLE while the file is missing.
      const loop = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", TOOL_LOOP_CONFIG_PATH);
      expect(loop.status).toBe(200);
      expect(loop.body.data.editable).toBe(false);
      expect(loop.body.data.companionV2).toBe("missing");
      expect(llmCalls).toHaveLength(0);
    } finally {
      try { await handle.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("RH02: owner POST creates/enables the real dataDir file; the running handle does NOT hot-swap; a fresh boot loads it and reloadRequired clears", async () => {
    const dir = tempDir("save-reload");
    const first = boot(dir);
    try {
      const saved = await invokePanel(first.handle.panelHandler, OWNER_PEER, "POST", RUNTIME_CONFIG_PATH, SAVE_BODY);
      expect(saved.status).toBe(200);
      expect(saved.body.data.state).toBe("enabled");
      expect(saved.body.data.enabled).toBe(true);
      expect(saved.body.data.reloadRequired).toBe(true);
      expect(existsSync(join(dir, "companion-v2.json"))).toBe(true);
      // No runtime hot swap: the already-booted handle still has no V2 objects.
      expect(first.handle.companionCapabilityRegistry).toBeUndefined();
      expect(first.handle.companionToolLoop).toBeUndefined();
      // Without a fresh boot the saved values remain pending for the runtime handle; the separate
      // tool-loop switch reads the file fresh, so it now sees an editable (but still off) switch.
      const loop = await invokePanel(first.handle.panelHandler, OWNER_PEER, "GET", TOOL_LOOP_CONFIG_PATH);
      expect(loop.body.data.editable).toBe(true);
      expect(loop.body.data.enabled).toBe(false);
      expect(first.llmCalls).toHaveLength(0);
    } finally {
      try { await first.handle.disposeAsync(); } catch { /* best effort */ }
    }

    const second = boot(dir);
    try {
      expect(second.handle.companionCapabilityRegistry).toBeDefined();
      expect(second.handle.companionToolLoop).toBeUndefined(); // toolLoop.enabled is still false
      const got = await invokePanel(second.handle.panelHandler, OWNER_PEER, "GET", RUNTIME_CONFIG_PATH);
      expect(got.status).toBe(200);
      expect(got.body.data.state).toBe("enabled");
      expect(got.body.data.enabled).toBe(true);
      expect(got.body.data.attempt).toBe(true);
      expect(got.body.data.reloadRequired).toBe(false);
      expect(got.body.data.context).toMatchObject({
        inputWindowTokens: 8192, outputReserveTokens: 1024, safetyMarginTokens: 256,
        toolSchemaReserveTokens: 512, stream: true, windowSource: "host-wiring:runtime-config",
      });
      expect(got.body.data.toolLoopEnabled).toBe(false);
      // After the fresh boot the existing tool-loop switch is editable on the same enabled document.
      const loop = await invokePanel(second.handle.panelHandler, OWNER_PEER, "GET", TOOL_LOOP_CONFIG_PATH);
      expect(loop.body.data.editable).toBe(true);
      expect(loop.body.data.enabled).toBe(false);
      expect(second.llmCalls).toHaveLength(0);
    } finally {
      try { await second.handle.disposeAsync(); } catch { /* best effort */ }
    }
  }, 60_000);
});
