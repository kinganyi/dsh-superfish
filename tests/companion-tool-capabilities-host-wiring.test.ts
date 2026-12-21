/**
 * Phase II P3 host wiring: the Companion capability registry store + owner configuration service
 * exist only inside the explicit opt-in Companion V2 block. Disabled boots never construct the
 * store or write its owner binding; enabled boots expose an EMPTY production catalog (test
 * fixtures register afterwards only through the trusted host store entrypoint). No Gateway,
 * executor, model call or real tool is involved.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PanelRequestHandler } from "../src/host/panel-routes.ts";
import type { WebServerPeerLike } from "../src/host/route-helpers.ts";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";

const OWNER = "owner";
const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const TOOL_PATH = "/superfish/api/companion/tool-capabilities";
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
  const dir = mkdtempSync(join(tmpdir(), `sf-cap-host-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function hostContext() {
  const logs: unknown[][] = [];
  const ctx = {
    on(): () => void { return () => {}; },
    get(): unknown { return undefined; },
    logger: {
      info(...args: unknown[]) { logs.push(["info", ...args]); },
      warn(...args: unknown[]) { logs.push(["warn", ...args]); },
      error(...args: unknown[]) { logs.push(["error", ...args]); },
    },
    llm: {
      async *stream() {
        yield { type: "text-delta", delta: JSON.stringify({ text: "未调用。" }) };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: "test", model: "one" }) },
  };
  return { ctx, logs };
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
    on() { return this; },
    once() { return this; },
    off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

function enabledHostConfig(): Record<string, unknown> {
  return {
    enabled: true,
    context: {
      inputWindowTokens: 14_848,
      outputReserveTokens: 1_024,
      safetyMarginTokens: 512,
      toolSchemaReserveTokens: 0,
      stream: false,
      windowSource: "host-capability-test-window",
    },
    attempt: true,
  };
}

function count(db: DatabaseSync, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

describe("Host opt-in wiring — CompanionCapabilityRegistryStore only with enabled Companion V2", () => {
  it("H1: default disabled boot creates no capability store/binding/rows and the owner route returns 404 COMPANION_CAPABILITY_DISABLED", async () => {
    const dir = tempDir("off");
    const host = hostContext();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionCapabilityRegistry).toBeUndefined();
      expect(handle.companionCoreMemory).toBeUndefined();
      const res = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", TOOL_PATH);
      expect(res.status).toBe(404);
      expect(res.body.error).toEqual({ code: "COMPANION_CAPABILITY_DISABLED", message: "工具能力配置未启用。" });
      expect(res.headers["cache-control"]).toContain("no-store");
      await handle.disposeAsync();
      handle = undefined;

      const db = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(count(db, "sf_companion_capability_owner_binding")).toBe(0);
        expect(count(db, "sf_companion_capability_registry")).toBe(0);
        expect(count(db, "sf_companion_capability_owner_configs")).toBe(0);
        expect(count(db, "sf_companion_capability_audit")).toBe(0);
      } finally {
        db.close();
      }
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("H2: enabled V2 Host constructs the store over controlDb/owner with an EMPTY catalog; only a later trusted fixture registration appears", async () => {
    const dir = tempDir("on");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig()), "utf8");
    const host = hostContext();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionCapabilityRegistry).toBeDefined();
      const store = handle.companionCapabilityRegistry!;
      expect(store.getBinding()).toMatchObject({ ownerId: OWNER });
      expect(store.listCapabilities()).toEqual([]);
      expect(store.listOwnerConfigs()).toEqual([]);
      expect(store.listAudit()).toEqual([]);

      const db = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        const binding = db.prepare(
          "SELECT owner_id FROM sf_companion_capability_owner_binding WHERE singleton=1",
        ).get() as { owner_id: string } | undefined;
        expect(binding?.owner_id).toBe(OWNER);
        expect(count(db, "sf_companion_capability_registry")).toBe(0);
        expect(count(db, "sf_companion_capability_owner_configs")).toBe(0);
        expect(count(db, "sf_companion_capability_audit")).toBe(0);
      } finally {
        db.close();
      }

      // Production-style empty state: owner GET succeeds with zero capabilities and nothing is registered.
      const empty = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", TOOL_PATH);
      expect(empty.status).toBe(200);
      expect(empty.body.ok).toBe(true);
      expect(empty.body.data.capabilities).toEqual([]);
      expect(empty.headers["x-content-type-options"]).toBe("nosniff");
      const unknown = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", `${TOOL_PATH}/owner/configure`, {
        capabilityId: "cp_missing", enabled: true, expectedConfigVersion: 0,
      });
      expect(unknown.status).toBe(404);
      expect(unknown.body.error.code).toBe("CAPABILITY_NOT_FOUND");

      // Test fixture only: registered through the trusted host store entrypoint (never a model tool).
      const reg = store.registerCapability({
        sourceId: "hostfixture.read", toolName: "list_notes", displayName: "只读笔记",
        description: "主机接线测试夹具", source: "plugin", sourceRef: "fixture://host-wiring",
        riskClass: "read", effectKind: "none_read", idempotent: true, toolProvider: "host_gateway",
        inputSchema: { type: "object", properties: { query: { type: "string" } } }, productionReady: true,
      });
      if (!reg.ok) throw new Error(reg.code);
      const listed = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", TOOL_PATH);
      expect(listed.body.data.capabilities).toHaveLength(1);
      expect(listed.body.data.capabilities[0]).toMatchObject({ id: reg.data.id, displayName: "只读笔记", ownerConfig: null });
      const configured = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", `${TOOL_PATH}/owner/configure`, {
        capabilityId: reg.data.id, enabled: true, allowAuto: false, allowedScopes: ["notes:read"], expectedConfigVersion: 0,
      });
      expect(configured.status).toBe(200);
      expect(configured.body.data.ownerConfig).toMatchObject({ configVersion: 1, enabled: true, allowedScopes: ["notes:read"] });
      expect(store.listAudit()).toHaveLength(2);
      await handle.disposeAsync();
      handle = undefined;
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);
});
