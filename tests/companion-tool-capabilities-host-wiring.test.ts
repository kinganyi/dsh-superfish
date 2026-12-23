/**
 * Phase II P3 host wiring: the Companion capability registry store, owner configuration service,
 * first built-in read-only manifest and host-internal Gateway exist only inside the explicit
 * opt-in Companion V2 block. Disabled boots construct none of them and write no owner binding or
 * manifest; enabled boots register the single built-in manifest idempotently. No HTTP execute
 * route, LLM tool loop, model call or external effect is involved.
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
      expect(handle.companionCapabilityGateway).toBeUndefined();
      expect(handle.companionCoreMemory).toBeUndefined();
      const res = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", TOOL_PATH);
      expect(res.status).toBe(404);
      expect(res.body.error).toEqual({ code: "COMPANION_CAPABILITY_DISABLED", message: "工具能力配置未启用。" });
      expect(res.headers["cache-control"]).toContain("no-store");
      const invoke = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", `${TOOL_PATH}/owner/invoke-readonly`, {
        capabilityId: "cp_fixture", scope: "global:read", confirm: true,
      });
      expect(invoke.status).toBe(404);
      expect(invoke.body.error).toEqual({ code: "COMPANION_CAPABILITY_DISABLED", message: "工具能力配置未启用。" });
      expect(invoke.headers["x-content-type-options"]).toBe("nosniff");
      await handle.disposeAsync();
      handle = undefined;

      const db = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(count(db, "sf_companion_capability_owner_binding")).toBe(0);
        expect(count(db, "sf_companion_capability_registry")).toBe(0);
        expect(count(db, "sf_companion_capability_owner_configs")).toBe(0);
        expect(count(db, "sf_companion_capability_audit")).toBe(0);
        expect(count(db, "sf_companion_capability_invocations")).toBe(0);
      } finally {
        db.close();
      }
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("H2: enabled V2 Host registers exactly one built-in manifest; owner must configure it before the internal Gateway can execute", async () => {
    const dir = tempDir("on");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig()), "utf8");
    const host = hostContext();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionCapabilityRegistry).toBeDefined();
      expect(handle.companionCapabilityGateway).toBeDefined();
      const store = handle.companionCapabilityRegistry!;
      expect(store.getBinding()).toMatchObject({ ownerId: OWNER });
      const initial = store.listCapabilities();
      expect(initial).toHaveLength(1);
      expect(initial[0]).toMatchObject({
        stableKey: "superfish:builtin.system_status.v1",
        displayName: "SuperFish 运行状态（只读）",
        description: "读取SuperFish本机安全状态摘要，不查询项目/聊天正文、不访问网络",
        source: "superfish", sourceRef: "builtin://system-status",
        riskClass: "read", effectKind: "none_read", idempotent: true,
        productionReady: true, enabled: true, riskFloor: "auto_allowed_candidate",
        toolProvider: "host_gateway",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      });
      const builtinId = initial[0]!.id;
      expect(store.listOwnerConfigs()).toEqual([]);
      expect(store.listAudit()).toHaveLength(1);
      expect(store.listAudit()[0]).toMatchObject({ action: "register", capabilityId: builtinId, targetVersion: 1 });

      const db = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        const binding = db.prepare(
          "SELECT owner_id FROM sf_companion_capability_owner_binding WHERE singleton=1",
        ).get() as { owner_id: string } | undefined;
        expect(binding?.owner_id).toBe(OWNER);
        expect(count(db, "sf_companion_capability_registry")).toBe(1);
        expect(count(db, "sf_companion_capability_owner_configs")).toBe(0);
        expect(count(db, "sf_companion_capability_audit")).toBe(1);
        expect(count(db, "sf_companion_capability_invocations")).toBe(0);
      } finally {
        db.close();
      }

      // Owner UI sees exactly the one built-in capability, unconfigured (default deny).
      const listedBefore = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", TOOL_PATH);
      expect(listedBefore.status).toBe(200);
      expect(listedBefore.body.ok).toBe(true);
      expect(listedBefore.body.data.capabilities).toHaveLength(1);
      expect(listedBefore.body.data.capabilities[0]).toMatchObject({
        id: builtinId, displayName: "SuperFish 运行状态（只读）", ownerConfig: null,
      });
      expect(listedBefore.headers["x-content-type-options"]).toBe("nosniff");
      expect(JSON.stringify(listedBefore.body)).not.toMatch(/inputSchema|ownerId|configuredById|token/i);

      // Unconfigured: the internal Gateway denies and audits denied, zero execution.
      const denied = await handle.companionCapabilityGateway!.execute(builtinId, { scope: "global:read" });
      expect(denied.ok).toBe(false);
      if (!denied.ok) {
        expect(denied.code).toBe("CAPABILITY_DENIED");
        expect(denied.detail).toMatchObject({ reasonCode: "DISABLED" });
      }

      // No HTTP execute route exists; the internal Gateway is not reachable from a request.
      const httpExecute = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", `${TOOL_PATH}/execute`, {
        capabilityId: builtinId, scope: "global:read",
      });
      expect(httpExecute.status).toBe(404);

      const unknown = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", `${TOOL_PATH}/owner/configure`, {
        capabilityId: "cp_missing", enabled: true, expectedConfigVersion: 0,
      });
      expect(unknown.status).toBe(404);
      expect(unknown.body.error.code).toBe("CAPABILITY_NOT_FOUND");

      // Owner explicitly configures auto-allow + exact scope via the existing owner route.
      const configured = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", `${TOOL_PATH}/owner/configure`, {
        capabilityId: builtinId, enabled: true, allowAuto: true, allowedScopes: ["global:read"], expectedConfigVersion: 0,
      });
      expect(configured.status).toBe(200);
      expect(configured.body.data.ownerConfig).toMatchObject({
        configVersion: 1, enabled: true, allowAuto: true, allowedScopes: ["global:read"],
      });
      // The trusted host-internal Gateway is the only execute entrypoint.
      const executed = await handle.companionCapabilityGateway!.execute(builtinId, { scope: "global:read" });
      expect(executed.ok).toBe(true);
      if (executed.ok) {
        expect(executed.data.outcome).toBe("executed");
        if (executed.data.outcome === "executed") {
          expect(executed.data.output).toEqual({ service: "superfish", companion: "online", readOnly: true });
          expect(typeof executed.data.auditId).toBe("string");
          expect("ownerId" in executed.data).toBe(false);
        }
      }
      expect(store.listAudit()).toHaveLength(2); // register + owner configure

      // Host wiring: the owner-authenticated invoke-readonly route reaches the real Gateway and
      // executes the built-in through the owner-confirmed channel (its own audit marker).
      const httpConfirmed = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", `${TOOL_PATH}/owner/invoke-readonly`, {
        capabilityId: builtinId, scope: "global:read", confirm: true,
      });
      expect(httpConfirmed.status).toBe(200);
      expect(httpConfirmed.headers["cache-control"]).toContain("no-store");
      expect(httpConfirmed.headers["x-content-type-options"]).toBe("nosniff");
      expect(httpConfirmed.body.ok).toBe(true);
      expect(httpConfirmed.body.data).toMatchObject({
        outcome: "executed",
        executedVia: "owner_confirmed",
        output: { service: "superfish", companion: "online", readOnly: true },
      });
      expect(typeof httpConfirmed.body.data.auditId).toBe("string");
      expect(JSON.stringify(httpConfirmed.body)).not.toMatch(/ownerId|global:read|token|secret/i);
      const confirmedRows = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(count(confirmedRows, "sf_companion_capability_invocations")).toBe(5);
        const rows = confirmedRows.prepare(
          "SELECT outcome, reason_code FROM sf_companion_capability_invocations ORDER BY seq ASC",
        ).all() as Array<{ outcome: string; reason_code: string }>;
        expect(rows.map((row) => `${row.outcome}:${row.reason_code}`)).toEqual([
          "denied:DISABLED",
          "started:AUTO_ALLOWED", "executed:AUTO_ALLOWED",
          "started:OWNER_CONFIRMED", "executed:OWNER_CONFIRMED",
        ]);
      } finally {
        confirmedRows.close();
      }

      // Test fixture only: registered through the trusted host store entrypoint (never a model tool).
      const reg = store.registerCapability({
        sourceId: "hostfixture.read", toolName: "list_notes", displayName: "只读笔记",
        description: "主机接线测试夹具", source: "plugin", sourceRef: "fixture://host-wiring",
        riskClass: "read", effectKind: "none_read", idempotent: true, toolProvider: "host_gateway",
        inputSchema: { type: "object", properties: { query: { type: "string" } } }, productionReady: true,
      });
      if (!reg.ok) throw new Error(reg.code);
      const listedAfter = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", TOOL_PATH);
      expect(listedAfter.body.data.capabilities).toHaveLength(2);
      expect(listedAfter.body.data.capabilities.map((c: any) => c.id).sort()).toEqual([builtinId, reg.data.id].sort());
      // Fixture has no handler: even an explicit auto config cannot execute through the Gateway.
      const fixtureConfigure = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", `${TOOL_PATH}/owner/configure`, {
        capabilityId: reg.data.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"], expectedConfigVersion: 0,
      });
      expect(fixtureConfigure.status).toBe(200);
      const noHandler = await handle.companionCapabilityGateway!.execute(reg.data.id, { scope: "notes:read" });
      expect(noHandler.ok).toBe(false);
      if (!noHandler.ok) expect(noHandler.detail).toMatchObject({ reasonCode: "HANDLER_NOT_FOUND" });
      expect(store.listAudit()).toHaveLength(4); // register builtin + configure builtin + register fixture + configure fixture
      const db2 = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(count(db2, "sf_companion_capability_invocations")).toBe(6); // denied + auto started/executed + owner-confirmed started/executed + HANDLER_NOT_FOUND denied
      } finally {
        db2.close();
      }
      await handle.disposeAsync();
      handle = undefined;
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("H3: restarting an enabled Host re-registers idempotently (still one manifest, one register audit) and keeps owner policy + audit", async () => {
    const dir = tempDir("restart");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig()), "utf8");
    const host = hostContext();
    let first: SuperfishRuntimeHandle | undefined;
    let second: SuperfishRuntimeHandle | undefined;
    try {
      first = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      const id = first.companionCapabilityRegistry!.listCapabilities()[0]!.id;
      const saved = first.companionCapabilityRegistry!.configureCapabilityOwner({
        capabilityId: id, enabled: true, allowAuto: true, allowedScopes: ["global:read"], expectedConfigVersion: 0,
      });
      expect(saved.ok).toBe(true);
      const run1 = await first.companionCapabilityGateway!.execute(id, { scope: "global:read" });
      expect(run1.ok && run1.data.outcome).toBe("executed");
      await first.disposeAsync();
      first = undefined;

      second = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      const store = second.companionCapabilityRegistry!;
      expect(store.listCapabilities()).toHaveLength(1);
      expect(store.listCapabilities()[0]!.id).toBe(id);
      expect(store.listAudit().filter((e) => e.action === "register")).toHaveLength(1);
      expect(store.listAudit()).toHaveLength(2); // one register + one owner configure
      expect(store.getOwnerConfig(id)).toMatchObject({ configVersion: 1, enabled: true, allowAuto: true, allowedScopes: ["global:read"] });
      const run2 = await second.companionCapabilityGateway!.execute(id, { scope: "global:read" });
      expect(run2.ok && run2.data.outcome).toBe("executed");
      // First run: started+executed; second run: started+executed. No extra register rows/timers/Writes on reboot.
      const db = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(count(db, "sf_companion_capability_registry")).toBe(1);
        expect(count(db, "sf_companion_capability_audit")).toBe(2);
        expect(count(db, "sf_companion_capability_invocations")).toBe(4);
      } finally {
        db.close();
      }
      await second.disposeAsync();
      second = undefined;
    } finally {
      try { await first?.disposeAsync(); } catch { /* best effort */ }
      try { await second?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);
});
