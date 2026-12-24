/**
 * Phase II P3 接续 host wiring: the optional Companion read-only tool loop is constructed only
 * when an explicitly enabled Companion V2 document also sets `toolLoop.enabled: true`. With the
 * default (no companion-v2.json, no toolLoop field, false) no loop is created at all. Enabled
 * boot only constructs the object from the existing gateway / grant-request service / registry
 * and exposes it as `SuperfishRuntimeHandle.companionToolLoop`; it registers no tool or host
 * hook, adds no route/UI, auto-enables no owner policy and calls no model.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PanelRequestHandler } from "../src/host/panel-routes.ts";
import type { WebServerPeerLike } from "../src/host/route-helpers.ts";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import {
  COMPANION_TOOL_LOOP_ASK_REASON,
  COMPANION_TOOL_LOOP_TOOL_NAME,
  CompanionToolLoop,
} from "../src/app/companion-tool-loop.ts";
import * as companionToolLoopModule from "../src/app/companion-tool-loop.ts";
import * as companionToolLoopRunnerModule from "../src/host/companion-tool-loop-runner.ts";

const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const HANDLE_PATH = "/superfish/api/companion/tool-capabilities";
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
  const dir = mkdtempSync(join(tmpdir(), `sf-tool-loop-host-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function hostContext(reply = "主机测试回复。", services: { sessionController?: unknown } = {}) {
  const llmCalls: unknown[] = [];
  const logs: unknown[][] = [];
  const ctx = {
    on(): () => void { return () => {}; },
    get(name?: string): unknown { return name === "sessionController" ? services.sessionController : undefined; },
    logger: {
      info(...args: unknown[]) { logs.push(["info", ...args]); },
      warn(...args: unknown[]) { logs.push(["warn", ...args]); },
      error(...args: unknown[]) { logs.push(["error", ...args]); },
    },
    llm: {
      async *stream(args: unknown) {
        llmCalls.push(args);
        yield { type: "text-delta", delta: JSON.stringify({ text: reply }) };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: "test", model: "one" }) },
  };
  return { ctx, logs, llmCalls, services };
}

function enabledHostConfig(toolLoop?: unknown): Record<string, unknown> {
  const config: Record<string, unknown> = {
    enabled: true,
    context: {
      inputWindowTokens: 14_848,
      outputReserveTokens: 1_024,
      safetyMarginTokens: 512,
      toolSchemaReserveTokens: 0,
      stream: false,
      windowSource: "host-tool-loop-test-window",
    },
    attempt: false,
  };
  if (toolLoop !== undefined) config.toolLoop = toolLoop;
  return config;
}

function count(db: DatabaseSync, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

function loopExec(callId: string) {
  return {
    name: COMPANION_TOOL_LOOP_TOOL_NAME,
    callId,
    arguments: {},
    agent: { id: "host-agent-1", session: { id: "host-session-1" } },
  };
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

describe("Host opt-in wiring — companionToolLoop exists only with Companion V2 + toolLoop.enabled", () => {
  it("TLH01: default disabled boot (no companion-v2.json) creates no loop/capability registry and calls no model", async () => {
    const dir = tempDir("off");
    const host = hostContext();
    const spy = vi.spyOn(companionToolLoopModule, "createCompanionToolLoop");
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionToolLoop).toBeUndefined();
      expect(handle.companionCapabilityRegistry).toBeUndefined();
      expect(handle.companionCapabilityGateway).toBeUndefined();
      expect(spy).not.toHaveBeenCalled();
      expect(host.llmCalls).toHaveLength(0);
      await handle.disposeAsync();
      handle = undefined;
      const db = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(count(db, "sf_companion_capability_registry")).toBe(0);
        expect(count(db, "sf_companion_capability_invocations")).toBe(0);
      } finally {
        db.close();
      }
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH02: Companion V2 enabled but toolLoop absent leaves companionToolLoop undefined (default false)", async () => {
    const dir = tempDir("absent");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig()), "utf8");
    const host = hostContext();
    const spy = vi.spyOn(companionToolLoopModule, "createCompanionToolLoop");
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionCapabilityRegistry).toBeDefined();
      expect(handle.companionToolLoop).toBeUndefined();
      expect(spy).not.toHaveBeenCalled();
      expect(host.llmCalls).toHaveLength(0);
      expect(handle.companionCapabilityRegistry!.listOwnerConfigs()).toEqual([]);
      expect(handle.companionCapabilityRegistry!.listAudit()).toHaveLength(1);
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH03: explicit toolLoop.enabled false is the same default-off path (no loop constructed)", async () => {
    const dir = tempDir("false");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig({ enabled: false })), "utf8");
    const host = hostContext();
    const spy = vi.spyOn(companionToolLoopModule, "createCompanionToolLoop");
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionCapabilityRegistry).toBeDefined();
      expect(handle.companionToolLoop).toBeUndefined();
      expect(spy).not.toHaveBeenCalled();
      expect(host.llmCalls).toHaveLength(0);
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH04: toolLoop.enabled true constructs one CompanionToolLoop from the existing gateway/service/registry and exposes the optional handle", async () => {
    const dir = tempDir("on");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig({ enabled: true })), "utf8");
    const host = hostContext();
    const spy = vi.spyOn(companionToolLoopModule, "createCompanionToolLoop");
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      const loop = handle.companionToolLoop;
      expect(loop).toBeInstanceOf(CompanionToolLoop);
      expect(loop!.tool.name).toBe(COMPANION_TOOL_LOOP_TOOL_NAME);
      expect(loop!.scope).toBe("global:read");
      const builtinId = handle.companionCapabilityRegistry!.listCapabilities()[0]!.id;
      expect(loop!.capabilityId).toBe(builtinId);
      expect(loop!.getDiagnostics()).toEqual({
        approvalRequests: 0, replayRejections: 0, approvalTimeouts: 0, approvalCancellations: 0, pendingApprovals: 0,
      });
      expect(loop!.pendingApprovalCount()).toBe(0);
      expect(loop!.listPendingApprovals()).toEqual([]);
      expect(spy).toHaveBeenCalledTimes(1);
      const options = spy.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(options.enabled).toBe(true);
      expect(options.gateway).toBe(handle.companionCapabilityGateway);
      expect(options.grantRequestService).toBe(handle.companionCapabilityGrantRequestService);
      expect(options.registryStore).toBe(handle.companionCapabilityRegistry);
      // P3 real-provider runner: the shared invocation store is passed for the budget preflight.
      expect(options.invocationsStore).toBeDefined();
      expect((options.invocationsStore as { listInvocations: () => unknown[] }).listInvocations()).toEqual([]);
      expect(handle.companionCapabilityRegistry!.listOwnerConfigs()).toEqual([]);
      expect(handle.companionCapabilityRegistry!.listAudit()).toHaveLength(1);
      expect(host.llmCalls).toHaveLength(0);
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH05: enabled loop does not auto-enable its capability policy; preExecute denies the builtin by default", async () => {
    const dir = tempDir("deny");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig({ enabled: true })), "utf8");
    const host = hostContext();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      const loop = handle.companionToolLoop!;
      expect(await loop.preExecute(loopExec("pre-deny-1"))).toEqual({
        kind: "deny", reason: "CAPABILITY_POLICY_DENIED:DISABLED",
      });
      expect(loop.getDiagnostics().approvalRequests).toBe(0);
      const db = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(count(db, "sf_companion_capability_owner_configs")).toBe(0);
        expect(count(db, "sf_companion_capability_invocations")).toBe(0);
        expect(count(db, "sf_companion_capability_grant_requests")).toBe(0);
      } finally {
        db.close();
      }
      expect(host.llmCalls).toHaveLength(0);
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH06: after an explicit owner allowAuto config, the wired loop allows preExecute and its tool.execute goes through the shared Gateway", async () => {
    const dir = tempDir("auto");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig({ enabled: true })), "utf8");
    const host = hostContext();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      const loop = handle.companionToolLoop!;
      const builtinId = handle.companionCapabilityRegistry!.listCapabilities()[0]!.id;
      const configured = handle.companionCapabilityRegistry!.configureCapabilityOwner({
        capabilityId: builtinId, enabled: true, allowAuto: true, allowedScopes: ["global:read"], expectedConfigVersion: 0,
      });
      expect(configured.ok).toBe(true);
      expect(await loop.preExecute(loopExec("pre-allow-1"))).toMatchObject({ kind: "allow", allowPolicy: true });
      const value = await loop.tool.execute({}, loopExec("exec-allow-1"));
      expect(value).toMatchObject({
        ok: true,
        executedVia: "auto_allowed",
        output: { service: "superfish", companion: "online", readOnly: true },
      });
      const db = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(count(db, "sf_companion_capability_invocations")).toBe(2); // started + executed
      } finally {
        db.close();
      }
      expect(host.llmCalls).toHaveLength(0);
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH07: an owner_confirm policy surfaces as preExecute ask without submitting a request, grant or invocation", async () => {
    const dir = tempDir("ask");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig({ enabled: true })), "utf8");
    const host = hostContext();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      const loop = handle.companionToolLoop!;
      const builtinId = handle.companionCapabilityRegistry!.listCapabilities()[0]!.id;
      const configured = handle.companionCapabilityRegistry!.configureCapabilityOwner({
        capabilityId: builtinId, enabled: true, allowAuto: false, allowedScopes: ["global:read"], expectedConfigVersion: 0,
      });
      expect(configured.ok).toBe(true);
      expect(await loop.preExecute(loopExec("pre-ask-1"))).toEqual({
        kind: "ask", reason: COMPANION_TOOL_LOOP_ASK_REASON,
      });
      expect(loop.listPendingApprovals()).toEqual([]);
      const db = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(count(db, "sf_companion_capability_grant_requests")).toBe(0);
        expect(count(db, "sf_companion_capability_invocations")).toBe(0);
      } finally {
        db.close();
      }
      expect(host.llmCalls).toHaveLength(0);
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH08: handle dispose disposes the companionToolLoop", async () => {
    const dir = tempDir("dispose");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig({ enabled: true })), "utf8");
    const host = hostContext();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      const loop = handle.companionToolLoop!;
      await handle.disposeAsync();
      handle = undefined;
      expect(await loop.preExecute(loopExec("post-dispose-1"))).toEqual({
        kind: "deny", reason: "COMPANION_TOOL_LOOP_DISPOSED",
      });
      expect(await loop.onApprovalRequest({ toolName: COMPANION_TOOL_LOOP_TOOL_NAME })).toBe("unavailable");
      expect(loop.pendingApprovalCount()).toBe(0);
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH09: an invalid toolLoop document fails closed to the legacy path (no partial V2, no loop)", async () => {
    const dir = tempDir("invalid");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify({
      ...enabledHostConfig(), toolLoop: { enabled: "true" },
    }), "utf8");
    const host = hostContext();
    const spy = vi.spyOn(companionToolLoopModule, "createCompanionToolLoop");
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionCapabilityRegistry).toBeUndefined();
      expect(handle.companionToolLoop).toBeUndefined();
      expect(spy).not.toHaveBeenCalled();
      expect(host.logs.some((line) => String(line[1]).includes("invalid_type"))).toBe(true);
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH10: toolLoop.enabled true does not change the existing /superfish/api/companion/ask response (same V2 config without it)", async () => {
    const dirOff = tempDir("ask-off");
    const dirOn = tempDir("ask-on");
    writeFileSync(join(dirOff, "companion-v2.json"), JSON.stringify(enabledHostConfig()), "utf8");
    writeFileSync(join(dirOn, "companion-v2.json"), JSON.stringify(enabledHostConfig({ enabled: true })), "utf8");
    const hostOff = hostContext("同样的回复。");
    const hostOn = hostContext("同样的回复。");
    let handleOff: SuperfishRuntimeHandle | undefined;
    let handleOn: SuperfishRuntimeHandle | undefined;
    try {
      handleOff = applyForTest(hostOff.ctx as never, {
        dataDir: dirOff, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      handleOn = applyForTest(hostOn.ctx as never, {
        dataDir: dirOn, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(hostOff.llmCalls).toHaveLength(0);
      expect(hostOn.llmCalls).toHaveLength(0);
      const resOff = await invokePanel(handleOff.panelHandler, OWNER_PEER, "POST", "/superfish/api/companion/ask", {
        requestId: "host-tool-loop-ask-off", text: "你好",
      });
      const resOn = await invokePanel(handleOn.panelHandler, OWNER_PEER, "POST", "/superfish/api/companion/ask", {
        requestId: "host-tool-loop-ask-on", text: "你好",
      });
      expect(resOff.status).toBe(200);
      expect(resOn.status).toBe(200);
      expect(resOn.body.ok).toBe(true);
      expect(resOn.body.data.assistant.text).toBe(resOff.body.data.assistant.text);
      expect(hostOn.llmCalls).toHaveLength(1);
      expect(hostOff.llmCalls).toHaveLength(1);
    } finally {
      try { await handleOff?.disposeAsync(); } catch { /* best effort */ }
      try { await handleOn?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH11: a disabled Companion V2 document ignores an enabled toolLoop (no V2 construct, no loop)", async () => {
    const dir = tempDir("root-off");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify({
      ...enabledHostConfig({ enabled: true }), enabled: false,
    }), "utf8");
    const host = hostContext();
    const spy = vi.spyOn(companionToolLoopModule, "createCompanionToolLoop");
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionCapabilityRegistry).toBeUndefined();
      expect(handle.companionToolLoop).toBeUndefined();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH12: the enabled loop exposes no new HTTP route and no capability owner policy is auto-created", async () => {
    const dir = tempDir("route");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig({ enabled: true })), "utf8");
    const host = hostContext();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      const res = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", "/superfish/api/companion/tool-loop");
      expect(res.status).toBe(404);
      const cap = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", HANDLE_PATH);
      expect(cap.status).toBe(200);
      expect(cap.body.data.capabilities).toHaveLength(1);
      expect(cap.body.data.capabilities[0].ownerConfig).toBeNull();
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH13: default disabled boot creates no companionToolLoopRunner (same literal switch as the loop)", async () => {
    const dir = tempDir("runner-off");
    const host = hostContext();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionToolLoopRunner).toBeUndefined();
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH14: toolLoop.enabled true constructs the host runner paired with the same loop instance", async () => {
    const dir = tempDir("runner-on");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig({ enabled: true })), "utf8");
    const host = hostContext();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      const runner = handle.companionToolLoopRunner;
      expect(runner).toBeDefined();
      expect(runner!.loop).toBe(handle.companionToolLoop);
      expect(runner!.isDisposed()).toBe(false);
      expect(runner!.getDiagnostics()).toEqual({ turns: 0, failures: 0, timeouts: 0, aborts: 0, activeTurns: 0 });
      expect(host.llmCalls).toHaveLength(0);
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH15: handle disposeAsync disposes the companionToolLoopRunner too", async () => {
    const dir = tempDir("runner-dispose");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig({ enabled: true })), "utf8");
    const host = hostContext();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      const runner = handle.companionToolLoopRunner!;
      await handle.disposeAsync();
      handle = undefined;
      expect(runner.isDisposed()).toBe(true);
      expect(await runner.runTurn({ text: "hello" })).toEqual({
        ok: false, code: "TOOL_LOOP_RUNNER_DISPOSED",
      });
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH16: toolLoop.enabled false leaves companionToolLoopRunner undefined (explicit false == default off)", async () => {
    const dir = tempDir("runner-false");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig({ enabled: false })), "utf8");
    const host = hostContext();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionToolLoop).toBeUndefined();
      expect(handle.companionToolLoopRunner).toBeUndefined();
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH17: enabled boot passes a getSessionController getter to createCompanionToolLoopRunner", async () => {
    const dir = tempDir("runner-session-controller");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig({ enabled: true })), "utf8");
    const sc = {
      prompt: async () => ({ accepted: true }),
      wait: async () => ({ reason: "idle", output: { records: [], truncated: false } }),
    };
    const host = hostContext(undefined, { sessionController: sc });
    const spy = vi.spyOn(companionToolLoopRunnerModule, "createCompanionToolLoopRunner");
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionToolLoopRunner).toBeDefined();
      expect(spy).toHaveBeenCalledTimes(1);
      const options = spy.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(options.loop).toBe(handle.companionToolLoop);
      expect(typeof options.getSessionController).toBe("function");
      expect((options.getSessionController as () => unknown)()).toBe(sc);
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH18: the getSessionController getter reads a sessionController mounted after boot", async () => {
    const dir = tempDir("runner-session-controller-late");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig({ enabled: true })), "utf8");
    const host = hostContext();
    const spy = vi.spyOn(companionToolLoopRunnerModule, "createCompanionToolLoopRunner");
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      const getter = (spy.mock.calls[0]?.[0] as Record<string, unknown>).getSessionController as () => unknown;
      expect(getter()).toBeNull();
      const late = { prompt: async () => ({ accepted: true }), wait: async () => ({ reason: "idle" }) };
      host.services.sessionController = late;
      expect(getter()).toBe(late);
      expect(handle.companionToolLoopRunner).toBeDefined();
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH19: without a sessionController the injected getter returns null (runner fails closed)", async () => {
    const dir = tempDir("runner-session-controller-absent");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig({ enabled: true })), "utf8");
    const host = hostContext();
    const spy = vi.spyOn(companionToolLoopRunnerModule, "createCompanionToolLoopRunner");
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      const options = spy.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(typeof options.getSessionController).toBe("function");
      expect((options.getSessionController as () => unknown)()).toBeNull();
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH20: default-disabled boot never constructs the runner even when sessionController exists", async () => {
    const dir = tempDir("runner-session-controller-off");
    const host = hostContext(undefined, { sessionController: { prompt: async () => ({ accepted: true }) } });
    const spy = vi.spyOn(companionToolLoopRunnerModule, "createCompanionToolLoopRunner");
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionToolLoopRunner).toBeUndefined();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLH21: runTurn 失败码经 onDiagnostics 进 host logger（只记固定码，不记正文）", async () => {
    const dir = tempDir("runner-diagnostics");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig({ enabled: true })), "utf8");
    const host = hostContext();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      const result = await handle.companionToolLoopRunner!.runTurn({ text: "正文机密-不写日志" });
      expect(result).toEqual({ ok: false, code: "TOOL_LOOP_RUNNER_AGENTS_UNAVAILABLE" });
      const warned = host.logs.filter((entry) => entry[0] === "warn").map((entry) => String(entry[1]));
      expect(warned.some((line) => line.includes("TOOL_LOOP_RUNNER_AGENTS_UNAVAILABLE"))).toBe(true);
      expect(warned.join("\n")).not.toContain("正文机密");
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);
});
