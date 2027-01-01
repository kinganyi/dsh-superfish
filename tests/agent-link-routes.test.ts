/**
 * Owner-only Agent Link HTTP routes — strict input/output contract and safe error mapping.
 *
 * Every case drives `tryHandleAgentLinkRoutes` directly with a synthetic RouteContext and in-memory
 * port doubles. No real app, session, database, network, filesystem mutation or credential is used.
 */
import { describe, expect, it, vi } from "vitest";
import type { LinkBinding, LinkTarget } from "../src/shared/agent-link.ts";
import { createRouteContext, panelAttribution, type RouteContext } from "../src/host/route-helpers.ts";
import {
  AGENT_LINKS_ROUTE_PREFIX,
  isAgentLinkLocalPath,
  tryHandleAgentLinkRoutes,
  type AgentLinkRoutePorts,
  type LinkBindInput,
  type LinkCatalog,
  type LinkEntry,
  type LinkGenerationInput,
} from "../src/host/routes/agent-link-routes.ts";

const WORKSPACE = String.raw`D:\synthetic-work\demo`;
const EXE = String.raw`C:\Apps\DSH\dsh.exe`;
const OWNER_ATTRIBUTION = panelAttribution(true, "owner");

const TARGET: LinkTarget = {
  app: "dsh",
  deviceId: "local",
  profileId: "profile-1",
  workspace: WORKSPACE,
  nativeId: "native-1",
  title: "原会话",
};

const BINDING: LinkBinding = {
  app: "dsh",
  deviceId: "local",
  profileId: "profile-1",
  workspace: WORKSPACE,
  sessionUid: "sess-1",
  generation: 2,
  title: "原会话",
  nativeId: "native-1",
  tier: "sidebar",
  mode: "command",
  keepContext: true,
  status: "ready",
};

const ENTRY: LinkEntry = {
  app: "dsh",
  installed: true,
  executable: EXE,
  dataDir: null,
  detail: "已检测到本机应用",
  version: "1.0.0",
  capabilities: {
    tiers: { sidebar: "available", background: "unsupported", task: "unknown", connector: "setup" },
    create: true,
    resume: true,
    context: true,
    observe: false,
    models: ["model-a"],
  },
  scope: { app: "dsh", deviceId: "local", profileId: "profile-1", workspace: WORKSPACE },
  recommended: "sidebar",
};

const CATALOG: LinkCatalog = {
  devices: [{ deviceId: "local", label: "本机", online: true }],
  entries: [ENTRY],
  directReady: true,
  commandReady: false,
};

interface Reply {
  readonly status: number;
  readonly ok: boolean;
  readonly data: unknown;
  readonly error: { readonly code: string; readonly message: string } | null;
}

interface CallOptions {
  readonly method: string;
  readonly path: string;
  readonly isOwner?: boolean;
  readonly body?: Record<string, unknown>;
  readonly rawText?: string;
  readonly abortBody?: boolean;
}

function makeContext(options: CallOptions) {
  const isOwner = options.isOwner ?? true;
  const queryIndex = options.path.indexOf("?");
  const subpath = queryIndex >= 0 ? options.path.slice(0, queryIndex) : options.path;
  const sp = new URLSearchParams(queryIndex >= 0 ? options.path.slice(queryIndex + 1) : "");
  const seg = subpath.split("/").filter((part) => part.length > 0);
  const replies: Reply[] = [];
  const calls: string[] = [];

  const denyOwnerRequired = (): void => {
    calls.push("denyOwnerRequired");
    replies.push({
      status: 403,
      ok: false,
      data: null,
      error: { code: "OWNER_REQUIRED", message: "该接口仅限宿主所有者（owner）访问与操作" },
    });
  };

  const rctx = {
    req: { method: options.method, url: `/superfish/api${options.path}` },
    res: { writableEnded: false, destroyed: false },
    peer: undefined,
    method: options.method,
    subpath,
    seg,
    sp,
    isOwner,
    deps: {},
    engine: {},
    outbox: {},
    readJsonBody: async () => ({
      ok: true,
      body: options.body ?? {},
      rawText: options.rawText ?? JSON.stringify(options.body ?? {}),
    }),
    readJsonBodyOrReply: async () => {
      calls.push("readJsonBodyOrReply");
      if (options.abortBody) {
        replies.push({
          status: 400,
          ok: false,
          data: null,
          error: { code: "INVALID_JSON", message: "Malformed JSON payload" },
        });
        return null;
      }
      return {
        body: options.body ?? {},
        rawText: options.rawText ?? JSON.stringify(options.body ?? {}),
      };
    },
    envelope: (ok: boolean, data: unknown, error: Reply["error"]) => ({ ok, data, error }),
    sendJson: (status: number, ok: boolean, data: unknown, error: Reply["error"]) => {
      calls.push(`sendJson:${status}`);
      replies.push({ status, ok, data, error });
    },
    denyOwnerRequired,
    requireOwner: () => {
      calls.push("requireOwner");
      if (!isOwner) {
        denyOwnerRequired();
        return false;
      }
      return true;
    },
    respondDomain: async () => {},
    actorFromBody: () => "owner",
    panelAttribution: (owner: boolean, actorId: string, delegationRef?: string | null) =>
      panelAttribution(owner, actorId, delegationRef),
  } as unknown as RouteContext;

  return { rctx, replies, calls, subpath, sp };
}

async function invoke(options: CallOptions, ports?: AgentLinkRoutePorts) {
  const ctx = makeContext(options);
  const handled = await tryHandleAgentLinkRoutes(ctx.rctx, ports);
  return { handled, ...ctx };
}

function makePorts(overrides: Partial<AgentLinkRoutePorts> = {}) {
  return {
    catalog: vi.fn(async () => CATALOG),
    probe: vi.fn(async () => CATALOG),
    binding: vi.fn(async () => ({ binding: BINDING as LinkBinding | null })),
    targets: vi.fn(async () => ({ targets: [TARGET], complete: true })),
    bind: vi.fn(async () => ({ binding: BINDING })),
    unbind: vi.fn(async () => ({ binding: null as LinkBinding | null })),
    clear: vi.fn(async () => ({ binding: BINDING as LinkBinding | null })),
    observe: vi.fn(async () => ({ turns: [{ role: "assistant" as const, text: "你好", eventId: "evt-1" }] })),
    ...overrides,
  };
}

function expectOk(result: Awaited<ReturnType<typeof invoke>>, data: unknown): Reply {
  expect(result.handled).toBe(true);
  expect(result.replies).toHaveLength(1);
  const reply = result.replies[0]!;
  expect(reply.status).toBe(200);
  expect(reply.ok).toBe(true);
  expect(reply.error).toBeNull();
  expect(reply.data).toStrictEqual(data);
  return reply;
}

function expectError(
  result: Awaited<ReturnType<typeof invoke>>,
  status: number,
  code: string,
): Reply {
  expect(result.handled).toBe(true);
  expect(result.replies).toHaveLength(1);
  const reply = result.replies[0]!;
  expect(reply.status).toBe(status);
  expect(reply.ok).toBe(false);
  expect(reply.data).toBeNull();
  expect(reply.error?.code).toBe(code);
  expect(typeof reply.error?.message).toBe("string");
  expect(reply.error!.message.length).toBeGreaterThan(0);
  return reply;
}

function expectOnlyCalled(ports: ReturnType<typeof makePorts>, allowed: readonly string[]): void {
  for (const [name, fn] of Object.entries(ports)) {
    if (allowed.includes(name)) {
      expect(fn, `${name} should be called once`).toHaveBeenCalledTimes(1);
    } else {
      expect(fn, `${name} should not be called`).not.toHaveBeenCalled();
    }
  }
}

function bindBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionUid: "sess-1",
    expectedGeneration: 2,
    deviceId: "local",
    app: "dsh",
    profileId: "profile-1",
    workspace: WORKSPACE,
    nativeId: "native-1",
    title: "原会话",
    tier: "sidebar",
    mode: "command",
    keepContext: true,
    ...overrides,
  };
}

const VALID_CALLS: ReadonlyArray<{
  readonly name: string;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly body?: Record<string, unknown>;
}> = [
  { name: "catalog", method: "GET", path: "/agent-links/catalog?deviceId=local" },
  { name: "probe", method: "POST", path: "/agent-links/probe", body: { deviceId: "local" } },
  { name: "binding", method: "GET", path: "/agent-links/binding?sessionUid=sess-1" },
  {
    name: "targets",
    method: "POST",
    path: "/agent-links/targets",
    body: { sessionUid: "sess-1", deviceId: "local", app: "dsh", query: "原" },
  },
  { name: "bind", method: "POST", path: "/agent-links/bind", body: bindBody() },
  { name: "unbind", method: "POST", path: "/agent-links/unbind", body: { sessionUid: "sess-1", expectedGeneration: 2 } },
  { name: "clear", method: "POST", path: "/agent-links/clear", body: { sessionUid: "sess-1", expectedGeneration: 2 } },
  { name: "observe", method: "POST", path: "/agent-links/observe", body: { sessionUid: "sess-1", expectedGeneration: 2 } },
];

describe("dispatch, owner gate and routing", () => {
  it("ignores paths outside the /agent-links prefix without checking the owner or calling ports", async () => {
    for (const path of ["/", "/overview", "/agent-linksx", "/agent-links2/catalog", "/agent-links-extra/bind"]) {
      const ports = makePorts();
      const result = await invoke({ method: "GET", path, isOwner: false }, ports);
      expect(result.handled).toBe(false);
      expect(result.replies).toEqual([]);
      expect(result.calls).toEqual([]);
      expectOnlyCalled(ports, []);
    }
  });

  it("calls requireOwner first on every /agent-links path, known or unknown, malformed or not", async () => {
    const paths = [
      { method: "GET", path: "/agent-links" },
      { method: "POST", path: "/agent-links/unknown" },
      { method: "GET", path: "/agent-links/catalog?deviceId=local&permissions=owner" },
      { method: "POST", path: "/agent-links/bind", body: bindBody(), rawText: '{"broken":' },
      { method: "DELETE", path: "/agent-links/binding?sessionUid=sess-1" },
      ...VALID_CALLS.map((call) => ({
        method: call.method,
        path: call.path,
        ...(call.body ? { body: call.body } : {}),
      })),
    ];
    for (const call of paths) {
      const ports = makePorts();
      const result = await invoke({ ...call, isOwner: false }, ports);
      expectError(result, 403, "OWNER_REQUIRED");
      expect(result.calls[0]).toBe("requireOwner");
      expect(result.calls).not.toContain("readJsonBodyOrReply");
      expect(result.calls.filter((entry) => entry === "denyOwnerRequired")).toHaveLength(1);
      expectOnlyCalled(ports, []);
    }
  });

  it("answers 404 for unknown paths under the prefix after the owner check", async () => {
    const ports = makePorts();
    const result = await invoke({ method: "GET", path: "/agent-links/unknown" }, ports);
    expectError(result, 404, "AGENT_LINK_NOT_FOUND");
    expectOnlyCalled(ports, []);
  });

  it("answers 405 for a known path with the wrong method and never reads the body", async () => {
    for (const call of VALID_CALLS) {
      const ports = makePorts();
      const wrongMethod = call.method === "GET" ? "POST" : "GET";
      const result = await invoke(
        { method: wrongMethod, path: call.path, ...(call.body ? { body: call.body } : {}) },
        ports,
      );
      expectError(result, 405, "AGENT_LINK_METHOD_NOT_ALLOWED");
      expect(result.calls).not.toContain("readJsonBodyOrReply");
      expectOnlyCalled(ports, []);
    }
    for (const call of VALID_CALLS.filter((entry) => entry.method === "POST")) {
      const ports = makePorts();
      const result = await invoke({ method: "DELETE", path: call.path, body: call.body }, ports);
      expectError(result, 405, "AGENT_LINK_METHOD_NOT_ALLOWED");
      expectOnlyCalled(ports, []);
    }
  });

  it("answers 503 when no ports object is attached, before reading body or query", async () => {
    for (const call of VALID_CALLS) {
      const result = await invoke({
        method: call.method,
        path: call.path,
        ...(call.body ? { body: call.body } : {}),
      }, undefined);
      expectError(result, 503, "AGENT_LINK_UNAVAILABLE");
      expect(result.calls).not.toContain("readJsonBodyOrReply");
    }
  });

  it("answers 503 for the specific endpoint whose port method is missing or not a function", async () => {
    for (const call of VALID_CALLS) {
      const ports = makePorts();
      (ports as Record<string, unknown>)[call.name] = undefined;
      const result = await invoke(
        { method: call.method, path: call.path, ...(call.body ? { body: call.body } : {}) },
        ports as unknown as AgentLinkRoutePorts,
      );
      expectError(result, 503, "AGENT_LINK_UNAVAILABLE");
      expect(result.calls).not.toContain("readJsonBodyOrReply");
      const withNonFunction = makePorts();
      (withNonFunction as Record<string, unknown>)[call.name] = "not-a-function";
      const second = await invoke(
        { method: call.method, path: call.path, ...(call.body ? { body: call.body } : {}) },
        withNonFunction as unknown as AgentLinkRoutePorts,
      );
      expectError(second, 503, "AGENT_LINK_UNAVAILABLE");
    }
  });

  it("keeps owner and method errors ahead of the missing-service error", async () => {
    expectError(
      await invoke({ method: "GET", path: "/agent-links/catalog?deviceId=local", isOwner: false }, undefined),
      403,
      "OWNER_REQUIRED",
    );
    expectError(
      await invoke({ method: "POST", path: "/agent-links/catalog?deviceId=local" }, undefined),
      405,
      "AGENT_LINK_METHOD_NOT_ALLOWED",
    );
    expectError(
      await invoke({ method: "GET", path: "/agent-links/nope" }, undefined),
      404,
      "AGENT_LINK_NOT_FOUND",
    );
  });

  it("rejects any query parameter on POST endpoints (identity cannot ride in the URL)", async () => {
    for (const call of VALID_CALLS.filter((entry) => entry.method === "POST")) {
      const ports = makePorts();
      const result = await invoke(
        {
          method: "POST",
          path: `${call.path}?actor=owner&isOwner=true`,
          ...(call.body ? { body: call.body } : {}),
        },
        ports,
      );
      expectError(result, 400, "AGENT_LINK_UNKNOWN_FIELD");
      expect(result.calls).not.toContain("readJsonBodyOrReply");
      expectOnlyCalled(ports, []);
    }
  });
});

describe("validated pass-through and host attribution", () => {
  it("catalog forwards the exact query plus host attribution and calls no other port", async () => {
    const ports = makePorts();
    const result = await invoke(
      { method: "GET", path: "/agent-links/catalog?deviceId=local&sessionUid=sess-1" },
      ports,
    );
    expectOk(result, CATALOG);
    expect(ports.catalog).toHaveBeenCalledTimes(1);
    expect(ports.catalog).toHaveBeenCalledWith({ deviceId: "local", sessionUid: "sess-1" }, OWNER_ATTRIBUTION);
    expect(result.calls).not.toContain("readJsonBodyOrReply");
    expectOnlyCalled(ports, ["catalog"]);
  });

  it("catalog without sessionUid passes only deviceId", async () => {
    const ports = makePorts();
    const result = await invoke({ method: "GET", path: "/agent-links/catalog?deviceId=local" }, ports);
    expectOk(result, CATALOG);
    expect(ports.catalog.mock.calls[0]![0]).toStrictEqual({ deviceId: "local" });
    expect(Object.keys(ports.catalog.mock.calls[0]![0] as object)).toEqual(["deviceId"]);
  });

  it("probe forwards all optional fields and an optional sessionUid verbatim", async () => {
    const ports = makePorts();
    const dataDir = String.raw`C:\Users\me\AppData\Roaming\DSH`;
    const result = await invoke(
      {
        method: "POST",
        path: "/agent-links/probe",
        body: { deviceId: "local", app: "dsh", executable: EXE, dataDir, sessionUid: "sess-1" },
      },
      ports,
    );
    expectOk(result, CATALOG);
    expect(ports.probe).toHaveBeenCalledWith(
      { deviceId: "local", app: "dsh", executable: EXE, dataDir, sessionUid: "sess-1" },
      OWNER_ATTRIBUTION,
    );
    expectOnlyCalled(ports, ["probe"]);
  });

  it("probe accepts a minimal body and accepts forward slashes in a local path", async () => {
    const minimal = makePorts();
    const first = await invoke(
      { method: "POST", path: "/agent-links/probe", body: { deviceId: "local" } },
      minimal,
    );
    expectOk(first, CATALOG);
    expect(minimal.probe.mock.calls[0]![0]).toStrictEqual({ deviceId: "local" });
    expect(Object.keys(minimal.probe.mock.calls[0]![0] as object)).toEqual(["deviceId"]);

    const slashed = makePorts();
    const second = await invoke(
      { method: "POST", path: "/agent-links/probe", body: { deviceId: "local", executable: "C:/Apps/DSH/dsh.exe" } },
      slashed,
    );
    expectOk(second, CATALOG);
    expect(slashed.probe.mock.calls[0]![0]).toStrictEqual({ deviceId: "local", executable: "C:/Apps/DSH/dsh.exe" });
  });

  it("binding returns only the base LinkBinding whitelist and strips internal verification fields", async () => {
    const ports = makePorts({
      binding: vi.fn(async () => ({
        binding: {
          ...BINDING,
          model: undefined,
          verification: { tiers: { hidden: "available" }, secret: "TOPSECRET_VERIFY" },
          createUnknown: true,
          lastVerifiedAt: "2026-12-28T00:00:00.000Z",
          lastCheckedAt: "2026-12-28T00:00:00.000Z",
          lastCheckStatus: "ready",
          revokedAt: null,
          clearedAt: null,
          createdAt: "2026-12-27T00:00:00.000Z",
          updatedAt: "2026-12-28T00:00:00.000Z",
          accessToken: "TOPSECRET_TOKEN",
        } as unknown as LinkBinding,
      })),
    });
    const result = await invoke({ method: "GET", path: "/agent-links/binding?sessionUid=sess-1" }, ports);
    const reply = expectOk(result, { binding: BINDING });
    expect(Object.keys((reply.data as { binding: object }).binding).sort()).toEqual(
      ["app", "deviceId", "generation", "keepContext", "mode", "nativeId", "profileId", "sessionUid", "status", "tier", "title", "workspace"],
    );
    expect(JSON.stringify(reply)).not.toContain("TOPSECRET");
    expectOnlyCalled(ports, ["binding"]);
  });

  it("binding keeps an optional non-empty model and omits a null or absent model", async () => {
    const withModel = makePorts({
      binding: vi.fn(async () => ({ binding: { ...BINDING, model: "model-a" } })),
    });
    const first = await invoke({ method: "GET", path: "/agent-links/binding?sessionUid=sess-1" }, withModel);
    expectOk(first, { binding: { ...BINDING, model: "model-a" } });

    const withNull = makePorts({
      binding: vi.fn(async () => ({ binding: { ...BINDING, model: null } as unknown as LinkBinding })),
    });
    const second = await invoke({ method: "GET", path: "/agent-links/binding?sessionUid=sess-1" }, withNull);
    const reply = expectOk(second, { binding: BINDING });
    expect("model" in (reply.data as { binding: object }).binding).toBe(false);
  });

  it("targets forwards the query verbatim and whitelists each target", async () => {
    const ports = makePorts({
      targets: vi.fn(async () => ({
        targets: [{ ...TARGET, token: "TOPSECRET_TARGET_FIELD", hostPath: "I:\\secret" } as unknown as LinkTarget],
        complete: false,
      })),
    });
    const result = await invoke(
      {
        method: "POST",
        path: "/agent-links/targets",
        body: { sessionUid: "sess-1", deviceId: "remote-1", app: "chatgpt", query: "项目 🚀" },
      },
      ports,
    );
    const reply = expectOk(result, { targets: [TARGET], complete: false });
    expect(ports.targets).toHaveBeenCalledWith(
      { sessionUid: "sess-1", deviceId: "remote-1", app: "chatgpt", query: "项目 🚀" },
      OWNER_ATTRIBUTION,
    );
    expect(Object.keys((reply.data as { targets: object[] }).targets[0]!).sort()).toEqual(
      ["app", "deviceId", "nativeId", "profileId", "title", "workspace"],
    );
    expect(JSON.stringify(reply)).not.toContain("TOPSECRET");
    expectOnlyCalled(ports, ["targets"]);
  });

  it("accepts an empty targets query and preserves it", async () => {
    const ports = makePorts();
    const result = await invoke(
      { method: "POST", path: "/agent-links/targets", body: { sessionUid: "sess-1", deviceId: "local", app: "zcode", query: "" } },
      ports,
    );
    expectOk(result, { targets: [TARGET], complete: true });
    expect(ports.targets.mock.calls[0]![0]).toStrictEqual({ sessionUid: "sess-1", deviceId: "local", app: "zcode", query: "" });
  });

  it("bind forwards every validated field verbatim, including whitespace/emoji in title and an explicit model", async () => {
    const ports = makePorts();
    const title = "  原会话 🚀  ";
    const body = bindBody({ title, model: "model-a", expectedGeneration: 3 });
    const result = await invoke({ method: "POST", path: "/agent-links/bind", body }, ports);
    expectOk(result, { binding: BINDING });
    const expectedInput: LinkBindInput = {
      sessionUid: "sess-1",
      expectedGeneration: 3,
      deviceId: "local",
      app: "dsh",
      profileId: "profile-1",
      workspace: WORKSPACE,
      nativeId: "native-1",
      title,
      tier: "sidebar",
      mode: "command",
      model: "model-a",
      keepContext: true,
    };
    expect(ports.bind).toHaveBeenCalledWith(expectedInput, OWNER_ATTRIBUTION);
    expectOnlyCalled(ports, ["bind"]);
  });

  it("bind accepts expectedGeneration null (no active binding) and nativeId null (create intent) and omits model", async () => {
    const ports = makePorts();
    const body = bindBody({ expectedGeneration: null, nativeId: null, mode: "command" });
    const result = await invoke({ method: "POST", path: "/agent-links/bind", body }, ports);
    expectOk(result, { binding: BINDING });
    const forwarded = ports.bind.mock.calls[0]![0] as Record<string, unknown>;
    expect(forwarded).toStrictEqual({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "dsh",
      profileId: "profile-1",
      workspace: WORKSPACE,
      nativeId: null,
      title: "原会话",
      tier: "sidebar",
      mode: "command",
      keepContext: true,
    });
    expect("model" in forwarded).toBe(false);
  });

  it("bind accepts generation 0, all documented tiers/modes/apps and keepContext false", async () => {
    for (const app of ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"]) {
      for (const tier of ["sidebar", "background", "task", "connector"]) {
        for (const mode of ["command", "direct"]) {
          const ports = makePorts();
          const result = await invoke(
            {
              method: "POST",
              path: "/agent-links/bind",
              body: bindBody({ expectedGeneration: 0, app, tier, mode, keepContext: false }),
            },
            ports,
          );
          expectOk(result, { binding: BINDING });
          expect((ports.bind.mock.calls[0]![0] as LinkBindInput).app).toBe(app);
          expect((ports.bind.mock.calls[0]![0] as LinkBindInput).tier).toBe(tier);
          expect((ports.bind.mock.calls[0]![0] as LinkBindInput).mode).toBe(mode);
          expect((ports.bind.mock.calls[0]![0] as LinkBindInput).keepContext).toBe(false);
        }
      }
    }
  });

  it("rebind forwards the observed generation and surfaces a stale-generation conflict without overwriting", async () => {
    let current: LinkBinding = { ...BINDING, generation: 2 };
    const bind = vi.fn(async (input: LinkBindInput) => {
      if (input.expectedGeneration !== null && input.expectedGeneration !== current.generation) {
        throw Object.assign(new Error("TOPSECRET_STALE_INTERNAL"), { code: "STALE_BINDING" });
      }
      current = {
        ...BINDING,
        generation: current.generation + 1,
        nativeId: input.nativeId ?? "native-new",
        title: input.title.length > 0 ? input.title : "新目标",
        tier: input.tier,
        mode: input.mode,
        ...(input.model !== undefined ? { model: input.model } : {}),
        keepContext: input.keepContext,
      };
      return { binding: current };
    });
    const ports = makePorts({ bind });

    const rebound = await invoke(
      {
        method: "POST",
        path: "/agent-links/bind",
        body: bindBody({
          expectedGeneration: 2,
          nativeId: "native-2",
          title: "新目标",
          tier: "background",
          mode: "direct",
        }),
      },
      ports,
    );
    expectOk(rebound, {
      binding: {
        ...BINDING,
        generation: 3,
        nativeId: "native-2",
        title: "新目标",
        tier: "background",
        mode: "direct",
      },
    });
    expect((bind.mock.calls[0]![0] as LinkBindInput).expectedGeneration).toBe(2);

    const stale = await invoke(
      {
        method: "POST",
        path: "/agent-links/bind",
        body: bindBody({ expectedGeneration: 2, nativeId: "native-3" }),
      },
      ports,
    );
    const reply = expectError(stale, 409, "AGENT_LINK_STALE_BINDING");
    expect(reply.error?.message).toBe("绑定已发生变化，请刷新后重试。");
    expect(JSON.stringify(reply)).not.toContain("TOPSECRET");
    expect(current.nativeId).toBe("native-2");
    expect(bind).toHaveBeenCalledTimes(2);
  });

  it("unbind, clear and observe forward the generation input and whitelist their outputs", async () => {
    const input: LinkGenerationInput = { sessionUid: "sess-1", expectedGeneration: 0 };

    const unbindPorts = makePorts();
    expectOk(
      await invoke({ method: "POST", path: "/agent-links/unbind", body: { ...input } }, unbindPorts),
      { binding: null },
    );
    expect(unbindPorts.unbind).toHaveBeenCalledWith(input, OWNER_ATTRIBUTION);
    expectOnlyCalled(unbindPorts, ["unbind"]);

    const clearPorts = makePorts({
      clear: vi.fn(async () => ({
        binding: { ...BINDING, generation: 4, status: "cleared", internal: "TOPSECRET_CLEARED" } as unknown as LinkBinding,
      })),
    });
    const clearReply = expectOk(
      await invoke({ method: "POST", path: "/agent-links/clear", body: { ...input } }, clearPorts),
      { binding: { ...BINDING, generation: 4, status: "cleared" } },
    );
    expect(JSON.stringify(clearReply)).not.toContain("TOPSECRET");
    expect(clearPorts.clear).toHaveBeenCalledWith(input, OWNER_ATTRIBUTION);
    expectOnlyCalled(clearPorts, ["clear"]);

    const observePorts = makePorts({
      observe: vi.fn(async () => ({
        turns: [
          { role: "user" as const, text: " 原样 \n 文本 ", eventId: "evt-1", raw: "TOPSECRET_TURN" },
          { role: "assistant" as const, text: "回复", eventId: "evt-2" },
        ] as never,
      })),
    });
    const observeReply = expectOk(
      await invoke({ method: "POST", path: "/agent-links/observe", body: { ...input } }, observePorts),
      {
        turns: [
          { role: "user", text: " 原样 \n 文本 ", eventId: "evt-1" },
          { role: "assistant", text: "回复", eventId: "evt-2" },
        ],
      },
    );
    expect(Object.keys((observeReply.data as { turns: object[] }).turns[0]!).sort()).toEqual(["eventId", "role", "text"]);
    expect(JSON.stringify(observeReply)).not.toContain("TOPSECRET");
    expect(observePorts.observe).toHaveBeenCalledWith(input, OWNER_ATTRIBUTION);
    expectOnlyCalled(observePorts, ["observe"]);
  });

  it("accepts synchronous and Promise-returning port methods alike", async () => {
    const ports: AgentLinkRoutePorts = {
      catalog: () => CATALOG,
      probe: () => Promise.resolve(CATALOG),
      binding: () => ({ binding: BINDING }),
      targets: async () => ({ targets: [TARGET], complete: true }),
      bind: () => Promise.resolve({ binding: BINDING }),
      unbind: () => ({ binding: null }),
      clear: () => Promise.resolve({ binding: null }),
      observe: () => ({ turns: [] }),
    };
    expectOk(await invoke({ method: "GET", path: "/agent-links/catalog?deviceId=local" }, ports), CATALOG);
    expectOk(await invoke({ method: "POST", path: "/agent-links/probe", body: { deviceId: "local" } }, ports), CATALOG);
    expectOk(await invoke({ method: "GET", path: "/agent-links/binding?sessionUid=sess-1" }, ports), { binding: BINDING });
    expectOk(
      await invoke(
        { method: "POST", path: "/agent-links/targets", body: { sessionUid: "sess-1", deviceId: "local", app: "dsh", query: "" } },
        ports,
      ),
      { targets: [TARGET], complete: true },
    );
    expectOk(await invoke({ method: "POST", path: "/agent-links/bind", body: bindBody() }, ports), { binding: BINDING });
    expectOk(
      await invoke({ method: "POST", path: "/agent-links/unbind", body: { sessionUid: "sess-1", expectedGeneration: 1 } }, ports),
      { binding: null },
    );
    expectOk(
      await invoke({ method: "POST", path: "/agent-links/clear", body: { sessionUid: "sess-1", expectedGeneration: 1 } }, ports),
      { binding: null },
    );
    expectOk(
      await invoke({ method: "POST", path: "/agent-links/observe", body: { sessionUid: "sess-1", expectedGeneration: 1 } }, ports),
      { turns: [] },
    );
  });

  it("calls ports methods with the ports object as their receiver", async () => {
    const ports = {
      snapshot: CATALOG,
      catalog(this: { readonly snapshot: LinkCatalog }) {
        return this.snapshot;
      },
    };
    const result = await invoke({ method: "GET", path: "/agent-links/catalog?deviceId=local" }, ports);
    expectOk(result, CATALOG);
  });

  it("every endpoint succeeds with its defaults and invokes only its own port", async () => {
    for (const call of VALID_CALLS) {
      const ports = makePorts();
      const result = await invoke(
        { method: call.method, path: call.path, ...(call.body ? { body: call.body } : {}) },
        ports,
      );
      expect(result.handled).toBe(true);
      expect(result.replies).toHaveLength(1);
      expect(result.replies[0]!.status).toBe(200);
      expect(result.replies[0]!.ok).toBe(true);
      expectOnlyCalled(ports, [call.name]);
    }
  });

  it("works with the real createRouteContext envelope, requireOwner and panelAttribution helpers", async () => {
    const run = async (
      peer: { readonly principal?: { readonly kind?: string } },
      isOwner: boolean,
      method: string,
      subpath: string,
      sp: URLSearchParams,
      body?: Record<string, unknown>,
    ) => {
      const output = { status: 0, text: "" };
      const req = {
        method,
        url: `/superfish/api${subpath}`,
        headers: {},
        ...(body !== undefined ? { body } : {}),
      } as never;
      const res = {
        writeHead(status: number) {
          output.status = status;
          return this;
        },
        end(payload: string) {
          output.text = payload;
          return this;
        },
      } as never;
      const rctx = createRouteContext({
        req,
        res,
        peer: peer as never,
        method,
        subpath,
        seg: subpath.split("/").filter(Boolean),
        sp,
        isOwner,
        startedMs: Date.now(),
        deps: { prefix: "/superfish/api", engine: {}, outbox: {} } as never,
      });
      const ports = makePorts();
      const handled = await tryHandleAgentLinkRoutes(rctx, ports);
      return { handled, output, parsed: JSON.parse(output.text), ports };
    };

    const first = await run(
      { principal: { kind: "owner" } },
      true,
      "GET",
      "/agent-links/catalog",
      new URLSearchParams("deviceId=local"),
    );
    expect(first.handled).toBe(true);
    expect(first.output.status).toBe(200);
    expect(first.parsed.ok).toBe(true);
    expect(first.parsed.data).toStrictEqual(CATALOG);
    expect(first.parsed.error).toBeNull();
    expect(typeof first.parsed.meta.ts).toBe("string");
    expect(first.parsed.meta.durationMs).toBeGreaterThanOrEqual(0);
    expect(first.ports.catalog).toHaveBeenCalledWith({ deviceId: "local" }, OWNER_ATTRIBUTION);

    const second = await run(
      { principal: { kind: "owner" } },
      true,
      "POST",
      "/agent-links/bind",
      new URLSearchParams(),
      bindBody(),
    );
    expect(second.handled).toBe(true);
    expect(second.output.status).toBe(200);
    expect(second.parsed.ok).toBe(true);
    expect(second.parsed.data).toStrictEqual({ binding: BINDING });
    expect(second.ports.bind).toHaveBeenCalledWith(
      {
        sessionUid: "sess-1",
        expectedGeneration: 2,
        deviceId: "local",
        app: "dsh",
        profileId: "profile-1",
        workspace: WORKSPACE,
        nativeId: "native-1",
        title: "原会话",
        tier: "sidebar",
        mode: "command",
        keepContext: true,
      },
      OWNER_ATTRIBUTION,
    );

    const denied = await run(
      { principal: { kind: "member", id: "member-1" } },
      false,
      "GET",
      "/agent-links/catalog",
      new URLSearchParams("deviceId=local"),
    );
    expect(denied.handled).toBe(true);
    expect(denied.output.status).toBe(403);
    expect(denied.parsed.ok).toBe(false);
    expect(denied.parsed.data).toBeNull();
    expect(denied.parsed.error.code).toBe("OWNER_REQUIRED");
    expectOnlyCalled(denied.ports, []);
  });
});

describe("strict input validation — queries", () => {
  it("rejects malformed catalog queries with 400 and never calls a port", async () => {
    const cases: ReadonlyArray<{ readonly path: string; readonly code: string }> = [
      { path: "/agent-links/catalog", code: "AGENT_LINK_INVALID_INPUT" },
      { path: "/agent-links/catalog?deviceId=", code: "AGENT_LINK_INVALID_INPUT" },
      { path: "/agent-links/catalog?deviceId=TOPSECRET%2Fbad", code: "AGENT_LINK_INVALID_INPUT" },
      { path: "/agent-links/catalog?deviceId=local%20device", code: "AGENT_LINK_INVALID_INPUT" },
      { path: `/agent-links/catalog?deviceId=${"a".repeat(129)}`, code: "AGENT_LINK_INVALID_INPUT" },
      { path: "/agent-links/catalog?deviceId=local&sessionUid=bad%00id", code: "AGENT_LINK_INVALID_INPUT" },
      { path: "/agent-links/catalog?deviceId=local&sessionUid=", code: "AGENT_LINK_INVALID_INPUT" },
      { path: "/agent-links/catalog?deviceId=local&deviceId=other", code: "AGENT_LINK_DUPLICATE_FIELD" },
      { path: "/agent-links/catalog?deviceId=local&sessionUid=a&sessionUid=b", code: "AGENT_LINK_DUPLICATE_FIELD" },
      { path: "/agent-links/catalog?deviceId=local&permissions=owner", code: "AGENT_LINK_UNKNOWN_FIELD" },
      { path: "/agent-links/catalog?deviceId=local&actor=owner", code: "AGENT_LINK_UNKNOWN_FIELD" },
    ];
    for (const entry of cases) {
      const ports = makePorts();
      const result = await invoke({ method: "GET", path: entry.path }, ports);
      const reply = expectError(result, 400, entry.code);
      expect(JSON.stringify(reply)).not.toContain("TOPSECRET");
      expectOnlyCalled(ports, []);
    }
  });

  it("rejects malformed binding queries with 400 and never calls a port", async () => {
    const cases: ReadonlyArray<{ readonly path: string; readonly code: string }> = [
      { path: "/agent-links/binding", code: "AGENT_LINK_INVALID_INPUT" },
      { path: "/agent-links/binding?sessionUid=", code: "AGENT_LINK_INVALID_INPUT" },
      { path: "/agent-links/binding?sessionUid=TOPSECRET%2Fbad", code: "AGENT_LINK_INVALID_INPUT" },
      { path: `/agent-links/binding?sessionUid=${"a".repeat(129)}`, code: "AGENT_LINK_INVALID_INPUT" },
      { path: "/agent-links/binding?sessionUid=a&sessionUid=b", code: "AGENT_LINK_DUPLICATE_FIELD" },
      { path: "/agent-links/binding?sessionUid=a&deviceId=local", code: "AGENT_LINK_UNKNOWN_FIELD" },
      { path: "/agent-links/binding?sessionUid=a&actor=owner", code: "AGENT_LINK_UNKNOWN_FIELD" },
    ];
    for (const entry of cases) {
      const ports = makePorts();
      const result = await invoke({ method: "GET", path: entry.path }, ports);
      const reply = expectError(result, 400, entry.code);
      expect(JSON.stringify(reply)).not.toContain("TOPSECRET");
      expectOnlyCalled(ports, []);
    }
  });
});

describe("strict input validation — POST bodies", () => {
  it("rejects malformed probe bodies (types, enums, paths, unknown fields, duplicates) without calling probe", async () => {
    const cases: ReadonlyArray<{ readonly body?: Record<string, unknown>; readonly rawText?: string; readonly code: string }> = [
      { body: {}, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: 123 }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "TOPSECRET/../x" }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "local", app: "chrome" }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "local", app: null }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "local", executable: "cmd.exe" }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "local", executable: "C:\\Apps\\a.cmd" }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "local", executable: "\\\\server\\share\\app.exe" }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "local", executable: "\\\\.\\pipe\\app.exe" }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "local", executable: "C:\\Apps\\con.exe" }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "local", executable: "C:\\TOPSECRET\\.aws\\app.exe" }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "local", executable: "" }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "local", dataDir: "relative\\data" }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "local", dataDir: "\\\\server\\share\\data" }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "local", dataDir: "\\\\.\\pipe\\data" }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "local", dataDir: "C:\\Users\\me\\.config\\gcloud" }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "local", dataDir: "C:\\TOPSECRET\\.ssh\\store" }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "local", dataDir: "C:\\TOPSECRET\\key.pem" }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "local", dataDir: "C:\\Users\\me\\.env.local" }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "local", sessionUid: 5 }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "local", sessionUid: null }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { deviceId: "local", command: "calc.exe" }, code: "AGENT_LINK_UNKNOWN_FIELD" },
      { body: { deviceId: "local", argv: ["x"] }, code: "AGENT_LINK_UNKNOWN_FIELD" },
      { body: { deviceId: "local", isOwner: true }, code: "AGENT_LINK_UNKNOWN_FIELD" },
      { body: { deviceId: "local", capabilities: { resume: "available" } }, code: "AGENT_LINK_UNKNOWN_FIELD" },
      { rawText: '{"deviceId":"local","deviceId":"other"}', code: "AGENT_LINK_DUPLICATE_FIELD" },
    ];
    for (const entry of cases) {
      const ports = makePorts();
      const result = await invoke(
        {
          method: "POST",
          path: "/agent-links/probe",
          ...(entry.body !== undefined ? { body: entry.body } : {}),
          ...(entry.rawText !== undefined ? { rawText: entry.rawText } : {}),
        },
        ports,
      );
      const reply = expectError(result, 400, entry.code);
      expect(JSON.stringify(reply)).not.toContain("TOPSECRET");
      expectOnlyCalled(ports, []);
    }
  });

  it("rejects malformed targets bodies and accepts only a real string query", async () => {
    const valid = { sessionUid: "sess-1", deviceId: "local", app: "dsh", query: "q" };
    const invalid: ReadonlyArray<{ readonly body: Record<string, unknown>; readonly code: string }> = [
      { body: { ...valid, query: undefined }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { ...valid, query: null }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { ...valid, query: 12 }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { ...valid, query: "x".repeat(257) }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { ...valid, query: "a\nb" }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { ...valid, sessionUid: "" }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { ...valid, deviceId: 1 }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { ...valid, app: "none" }, code: "AGENT_LINK_INVALID_INPUT" },
      { body: { ...valid, actor: "owner" }, code: "AGENT_LINK_UNKNOWN_FIELD" },
      { body: { ...valid, target: { nativeId: "forged" } }, code: "AGENT_LINK_UNKNOWN_FIELD" },
      { body: { ...valid, deleted: true }, code: "AGENT_LINK_UNKNOWN_FIELD" },
    ];
    for (const entry of invalid) {
      const ports = makePorts();
      const result = await invoke({ method: "POST", path: "/agent-links/targets", body: entry.body }, ports);
      expectError(result, 400, entry.code);
      expectOnlyCalled(ports, []);
    }
    const ports = makePorts();
    const duplicate = await invoke(
      {
        method: "POST",
        path: "/agent-links/targets",
        rawText: '{"sessionUid":"s1","deviceId":"local","app":"dsh","query":"q","query":"r"}',
      },
      ports,
    );
    expectError(duplicate, 400, "AGENT_LINK_DUPLICATE_FIELD");
    expectOnlyCalled(ports, []);
    // The `query: undefined` case above is not representable over real JSON; it mirrors an absent key.
    const missing = makePorts();
    const { query: _drop, ...withoutQuery } = valid;
    expectError(
      await invoke({ method: "POST", path: "/agent-links/targets", body: withoutQuery }, missing),
      400,
      "AGENT_LINK_INVALID_INPUT",
    );
    expectOnlyCalled(missing, []);
  });

  it("rejects every missing or malformed bind field with 400 and never calls bind", async () => {
    const required = [
      "sessionUid",
      "expectedGeneration",
      "deviceId",
      "app",
      "profileId",
      "workspace",
      "nativeId",
      "title",
      "tier",
      "mode",
      "keepContext",
    ] as const;
    for (const key of required) {
      const body = bindBody();
      delete body[key];
      const ports = makePorts();
      const result = await invoke({ method: "POST", path: "/agent-links/bind", body }, ports);
      expectError(result, 400, "AGENT_LINK_INVALID_INPUT");
      expectOnlyCalled(ports, []);
    }

    const invalid: ReadonlyArray<Record<string, unknown>> = [
      { expectedGeneration: "2" },
      { expectedGeneration: -1 },
      { expectedGeneration: 1.5 },
      { expectedGeneration: Number.NaN },
      { expectedGeneration: Number.MAX_SAFE_INTEGER + 1 },
      { sessionUid: "bad id" },
      { sessionUid: "" },
      { deviceId: "a".repeat(129) },
      { app: "unknown" },
      { app: null },
      { tier: "fast" },
      { mode: "relay" },
      { profileId: "" },
      { profileId: "  " },
      { profileId: "a".repeat(257) },
      { profileId: "profile\n1" },
      { profileId: " profile-1" },
      { profileId: 7 },
      { title: null },
      { title: 7 },
      { title: "x".repeat(513) },
      { title: "line\nbreak" },
      { nativeId: "" },
      { nativeId: " native-1" },
      { nativeId: "native\n1" },
      { nativeId: 7 },
      { nativeId: "n".repeat(257) },
      { model: "" },
      { model: null },
      { model: 7 },
      { model: "model\nx" },
      { model: "m".repeat(257) },
      { keepContext: "true" },
      { keepContext: 1 },
      { keepContext: null },
    ];
    for (const override of invalid) {
      const ports = makePorts();
      const result = await invoke(
        { method: "POST", path: "/agent-links/bind", body: bindBody(override) },
        ports,
      );
      expectError(result, 400, "AGENT_LINK_INVALID_INPUT");
      expectOnlyCalled(ports, []);
    }

    const unknownFields: ReadonlyArray<Record<string, unknown>> = [
      { actor: "owner" },
      { isOwner: true },
      { humanApprovalVerified: true },
      { capabilities: { tiers: { sidebar: "available" }, create: true, resume: true, context: true, observe: true } },
      { evidence: "available" },
      { deleted: true },
      { command: "calc.exe" },
      { profile: "another" },
      { generation: 99 },
    ];
    for (const override of unknownFields) {
      const ports = makePorts();
      const result = await invoke(
        { method: "POST", path: "/agent-links/bind", body: bindBody(override) },
        ports,
      );
      expectError(result, 400, "AGENT_LINK_UNKNOWN_FIELD");
      expectOnlyCalled(ports, []);
    }

    const duplicatePorts = makePorts();
    const duplicate = await invoke(
      {
        method: "POST",
        path: "/agent-links/bind",
        rawText: JSON.stringify(bindBody()).replace('"tier":"sidebar"', '"tier":"sidebar","tier":"connector"'),
      },
      duplicatePorts,
    );
    expectError(duplicate, 400, "AGENT_LINK_DUPLICATE_FIELD");
    expectOnlyCalled(duplicatePorts, []);
  });

  it("rejects unsupported workspace path forms and credential locations without echoing the value", async () => {
    const badPaths = [
      "",
      "relative",
      "relative\\path",
      ".\\work",
      "..\\work",
      "C:relative",
      "/tmp/work",
      "\\\\server\\share\\work",
      "//server/share/work",
      "\\\\.\\pipe\\work",
      "\\\\?\\C:\\work",
      "C:\\work\\..\\other",
      "C:\\work\\.\\other",
      "C:\\work\\\\nested",
      "C:\\work\\NUL",
      "C:\\work\\con.txt",
      "C:\\work\\b:c",
      "C:\\work\\file.",
      "C:\\work\\file ",
      "C:\\work\\a*b",
      "C:\\work\\.ssh\\keys",
      "C:\\work\\.aws\\credentials",
      "C:\\work\\.env",
      "C:\\work\\.env.production",
      "C:\\work\\certs\\server.pem",
      "C:\\work\\client.key",
      "C:\\work\\bundle.p12",
      "C:\\work\\secrets\\store",
      "C:\\work\\.git\\config",
      "C:\\work\\Login Data",
      "C:\\TOPSECRET\\a\u0007b",
      "C:\\TOPSECRET\\a\nb",
      `C:\\${"a".repeat(1022)}`,
    ];
    for (const workspace of badPaths) {
      const ports = makePorts();
      const result = await invoke(
        { method: "POST", path: "/agent-links/bind", body: bindBody({ workspace }) },
        ports,
      );
      const reply = expectError(result, 400, "AGENT_LINK_INVALID_INPUT");
      expect(JSON.stringify(reply)).not.toContain("TOPSECRET");
      expectOnlyCalled(ports, []);
    }
  });

  it("accepts native local workspace forms and forwards them unmodified", async () => {
    const goodPaths = [
      "C:\\",
      "C:/",
      WORKSPACE,
      `${WORKSPACE}\\`,
      "C:/Apps/Work",
      "C:\\Program Files\\SuperFish Work",
      "D:\\synthetic-work\\中文 目录\\演示",
      "C:\\repo\\.hidden\\app",
    ];
    for (const workspace of goodPaths) {
      const ports = makePorts();
      const result = await invoke(
        { method: "POST", path: "/agent-links/bind", body: bindBody({ workspace }) },
        ports,
      );
      expectOk(result, { binding: BINDING });
      expect((ports.bind.mock.calls[0]![0] as LinkBindInput).workspace).toBe(workspace);
    }
  });

  it("rejects malformed generation bodies for unbind, clear and observe", async () => {
    for (const endpoint of ["unbind", "clear", "observe"] as const) {
      const base = { sessionUid: "sess-1", expectedGeneration: 1 };
      const invalid: ReadonlyArray<{ readonly body: Record<string, unknown>; readonly code: string }> = [
        { body: { expectedGeneration: 1 }, code: "AGENT_LINK_INVALID_INPUT" },
        { body: { sessionUid: "sess-1" }, code: "AGENT_LINK_INVALID_INPUT" },
        { body: { ...base, expectedGeneration: null }, code: "AGENT_LINK_INVALID_INPUT" },
        { body: { ...base, expectedGeneration: -1 }, code: "AGENT_LINK_INVALID_INPUT" },
        { body: { ...base, expectedGeneration: 1.5 }, code: "AGENT_LINK_INVALID_INPUT" },
        { body: { ...base, expectedGeneration: "1" }, code: "AGENT_LINK_INVALID_INPUT" },
        { body: { ...base, expectedGeneration: Number.NaN }, code: "AGENT_LINK_INVALID_INPUT" },
        { body: { ...base, sessionUid: "" }, code: "AGENT_LINK_INVALID_INPUT" },
        { body: { ...base, sessionUid: "bad id" }, code: "AGENT_LINK_INVALID_INPUT" },
        { body: { ...base, actor: "owner" }, code: "AGENT_LINK_UNKNOWN_FIELD" },
        { body: { ...base, isOwner: true }, code: "AGENT_LINK_UNKNOWN_FIELD" },
        { body: { ...base, deleted: true }, code: "AGENT_LINK_UNKNOWN_FIELD" },
        { body: { ...base, capabilities: {} }, code: "AGENT_LINK_UNKNOWN_FIELD" },
      ];
      for (const entry of invalid) {
        const ports = makePorts();
        const result = await invoke({ method: "POST", path: `/agent-links/${endpoint}`, body: entry.body }, ports);
        expectError(result, 400, entry.code);
        expectOnlyCalled(ports, []);
      }
      const duplicatePorts = makePorts();
      const duplicate = await invoke(
        {
          method: "POST",
          path: `/agent-links/${endpoint}`,
          rawText: '{"sessionUid":"sess-1","expectedGeneration":1,"expectedGeneration":2}',
        },
        duplicatePorts,
      );
      expectError(duplicate, 400, "AGENT_LINK_DUPLICATE_FIELD");
      expectOnlyCalled(duplicatePorts, []);
    }
  });

  it("stops without a double reply or port call when the shared body reader already rejected the body", async () => {
    for (const call of VALID_CALLS.filter((entry) => entry.method === "POST")) {
      const ports = makePorts();
      const result = await invoke(
        { method: "POST", path: call.path, abortBody: true },
        ports,
      );
      expect(result.handled).toBe(true);
      expect(result.replies).toHaveLength(1);
      expect(result.replies[0]!.error?.code).toBe("INVALID_JSON");
      expect(result.calls.filter((entry) => entry.startsWith("sendJson"))).toHaveLength(0);
      expectOnlyCalled(ports, []);
    }
  });

  it("rejects malformed JSON primitives or arrays delivered by a fake reader", async () => {
    for (const body of [null, [], "text", 5] as unknown[]) {
      const ports = makePorts();
      const ctx = makeContext({ method: "POST", path: "/agent-links/probe", body: { deviceId: "local" } });
      // Replace the reader directly to simulate a non-object parsed payload.
      (ctx.rctx as unknown as { readJsonBodyOrReply: () => Promise<unknown> }).readJsonBodyOrReply = async () => ({
        body: body as unknown,
        rawText: JSON.stringify(body),
      });
      const handled = await tryHandleAgentLinkRoutes(ctx.rctx, ports);
      expect(handled).toBe(true);
      expect(ctx.replies).toHaveLength(1);
      expect(ctx.replies[0]!.status).toBe(400);
      expect(ctx.replies[0]!.error?.code).toBe("AGENT_LINK_INVALID_INPUT");
      expectOnlyCalled(ports, []);
    }
  });
});

describe("port failure mapping and no-leak guarantees", () => {
  it("maps every known AgentLinkService error code to its safe status/code/message", async () => {
    const cases: ReadonlyArray<{ readonly thrown: string; readonly status: number; readonly code: string; readonly message: string }> = [
      { thrown: "INVALID_INPUT", status: 400, code: "AGENT_LINK_INVALID_INPUT", message: "请求参数不符合要求。" },
      { thrown: "LOOPBACK", status: 400, code: "AGENT_LINK_INVALID_INPUT", message: "不能将当前会话绑定为自身的外部目标。" },
      { thrown: "UNAUTHORIZED", status: 403, code: "AGENT_LINK_FORBIDDEN", message: "当前操作未获授权。" },
      { thrown: "STALE_BINDING", status: 409, code: "AGENT_LINK_STALE_BINDING", message: "绑定已发生变化，请刷新后重试。" },
      { thrown: "ALREADY_BOUND", status: 409, code: "AGENT_LINK_CONFLICT", message: "当前会话已存在绑定，请刷新后重试。" },
      { thrown: "TARGET_CLAIMED", status: 409, code: "AGENT_LINK_CONFLICT", message: "该目标已被其他会话占用，请重新选择。" },
      { thrown: "TIER_NOT_AVAILABLE", status: 409, code: "AGENT_LINK_UNSUPPORTED", message: "当前目标不支持所选的接入方式。" },
      { thrown: "MODEL_UNAVAILABLE", status: 409, code: "AGENT_LINK_UNSUPPORTED", message: "当前目标不支持所选模型。" },
      { thrown: "CREATE_UNSUPPORTED", status: 409, code: "AGENT_LINK_UNSUPPORTED", message: "当前目标不支持新建会话。" },
      { thrown: "TARGET_DELETED", status: 409, code: "AGENT_LINK_TARGET_STATE", message: "目标会话已删除。" },
      { thrown: "TARGET_ARCHIVED", status: 409, code: "AGENT_LINK_TARGET_STATE", message: "目标会话已归档。" },
      { thrown: "TARGET_BUSY", status: 409, code: "AGENT_LINK_TARGET_STATE", message: "目标会话正忙，请稍后再试。" },
      { thrown: "TARGET_AUTH", status: 409, code: "AGENT_LINK_TARGET_STATE", message: "目标应用需要登录。" },
      { thrown: "TARGET_OFFLINE", status: 409, code: "AGENT_LINK_TARGET_STATE", message: "目标当前离线。" },
      { thrown: "TARGET_MISMATCH", status: 409, code: "AGENT_LINK_TARGET_STATE", message: "目标身份与所选范围不一致。" },
      { thrown: "TARGET_UNKNOWN", status: 409, code: "AGENT_LINK_TARGET_STATE", message: "暂时无法核实目标状态。" },
      { thrown: "TARGET_UNSUPPORTED", status: 409, code: "AGENT_LINK_TARGET_STATE", message: "目标暂不支持此操作。" },
      { thrown: "NOT_BOUND", status: 409, code: "AGENT_LINK_NOT_BOUND", message: "当前会话尚未绑定外部目标。" },
      { thrown: "NOT_MIGRATED", status: 503, code: "AGENT_LINK_UNAVAILABLE", message: "智能体接入服务暂不可用。" },
      { thrown: "DRIVER_UNAVAILABLE", status: 503, code: "AGENT_LINK_UNAVAILABLE", message: "目标应用暂不可用或尚未配置可信驱动。" },
      { thrown: "DRIVER_INVALID", status: 503, code: "AGENT_LINK_UNAVAILABLE", message: "智能体接入服务暂不可用。" },
      { thrown: "DRIVER_CONFLICT", status: 503, code: "AGENT_LINK_UNAVAILABLE", message: "智能体接入服务暂不可用。" },
      { thrown: "DRIVER_SCOPE_MISMATCH", status: 503, code: "AGENT_LINK_UNAVAILABLE", message: "智能体接入服务暂不可用。" },
    ];
    for (const entry of cases) {
      const error = Object.assign(new Error("TOPSECRET_INTERNAL_DETAIL token=abc stack"), { code: entry.thrown });
      const ports = makePorts({ bind: vi.fn(() => { throw error; }) });
      const result = await invoke({ method: "POST", path: "/agent-links/bind", body: bindBody() }, ports);
      const reply = expectError(result, entry.status, entry.code);
      expect(reply.error?.message).toBe(entry.message);
      const wire = JSON.stringify(reply);
      expect(wire).not.toContain("TOPSECRET");
      expect(wire).not.toContain("token=abc");
      expect(wire).not.toContain("内部");
      expectOnlyCalled(ports, ["bind"]);
    }
  });

  it("maps async rejections and sync throws through the same table for other endpoints", async () => {
    const rejection = makePorts({
      observe: vi.fn(async () => {
        throw Object.assign(new Error("TOPSECRET_REJECT"), { code: "TARGET_OFFLINE" });
      }),
    });
    const first = await invoke(
      { method: "POST", path: "/agent-links/observe", body: { sessionUid: "sess-1", expectedGeneration: 1 } },
      rejection,
    );
    expectError(first, 409, "AGENT_LINK_TARGET_STATE");
    expect(JSON.stringify(first.replies[0])).not.toContain("TOPSECRET");

    const probeFailure = makePorts({
      probe: vi.fn(() => {
        throw Object.assign(new Error("TOPSECRET_PROBE"), { code: "DRIVER_UNAVAILABLE" });
      }),
    });
    const second = await invoke({ method: "POST", path: "/agent-links/probe", body: { deviceId: "local" } }, probeFailure);
    expectError(second, 503, "AGENT_LINK_UNAVAILABLE");
    expect(JSON.stringify(second.replies[0])).not.toContain("TOPSECRET");

    const catalogFailure = makePorts({
      catalog: vi.fn(async () => {
        throw Object.assign(new Error("TOPSECRET_CATALOG"), { code: "STALE_BINDING" });
      }),
    });
    const third = await invoke({ method: "GET", path: "/agent-links/catalog?deviceId=local" }, catalogFailure);
    expectError(third, 409, "AGENT_LINK_STALE_BINDING");
    expect(JSON.stringify(third.replies[0])).not.toContain("TOPSECRET");
  });

  it("never leaks message/stack/code of unknown errors, strings, hostile getters or prototype-named codes", async () => {
    const thrownValues: unknown[] = [
      new Error("TOPSECRET_RAW_MESSAGE at I:\\secret\\path"),
      "TOPSECRET_STRING",
      { code: "TOPSECRET_PRIVATE_CODE", message: "TOPSECRET_OBJECT_MESSAGE" },
      { code: 500, message: "TOPSECRET_NUMERIC" },
      { code: "toString", message: "TOPSECRET_PROTO" },
      { code: "__proto__", message: "TOPSECRET_PROTO2" },
      { code: "constructor", message: "TOPSECRET_PROTO3" },
      { get code(): string { throw new Error("TOPSECRET_GETTER"); } },
      null,
      undefined,
      Symbol("TOPSECRET_SYMBOL"),
    ];
    for (const thrown of thrownValues) {
      const ports = makePorts({
        bind: vi.fn(() => {
          throw thrown;
        }),
      });
      const result = await invoke({ method: "POST", path: "/agent-links/bind", body: bindBody() }, ports);
      const reply = expectError(result, 500, "AGENT_LINK_FAILED");
      expect(reply.error?.message).toBe("智能体接入操作失败，请稍后重试。");
      const wire = JSON.stringify(reply);
      expect(wire).not.toContain("TOPSECRET");
      expect(wire).not.toContain("INVALID_INPUT");
      expectOnlyCalled(ports, ["bind"]);
    }
  });

  it("rejects malformed port results with 500 AGENT_LINK_BAD_RESPONSE and does not echo internals", async () => {
    const scenarios: ReadonlyArray<{ readonly path: string; readonly method: "GET" | "POST"; readonly body?: Record<string, unknown>; readonly override: Partial<AgentLinkRoutePorts>; readonly call: string }> = [
      { method: "GET", path: "/agent-links/binding?sessionUid=sess-1", override: { binding: vi.fn(async () => ({} as never)) }, call: "binding" },
      { method: "GET", path: "/agent-links/binding?sessionUid=sess-1", override: { binding: vi.fn(async () => ({ binding: { ...BINDING, generation: -1 } } as never)) }, call: "binding" },
      { method: "GET", path: "/agent-links/binding?sessionUid=sess-1", override: { binding: vi.fn(async () => ({ binding: "TOPSECRET_STRING" } as never)) }, call: "binding" },
      { method: "GET", path: "/agent-links/binding?sessionUid=sess-1", override: { binding: vi.fn(async () => ({ binding: { ...BINDING, nativeId: undefined } } as never)) }, call: "binding" },
      { method: "GET", path: "/agent-links/binding?sessionUid=sess-1", override: { binding: vi.fn(async () => ({ binding: { ...BINDING, app: "chrome" } } as never)) }, call: "binding" },
      { method: "POST", path: "/agent-links/bind", body: bindBody(), override: { bind: vi.fn(async () => ({ binding: null } as never)) }, call: "bind" },
      { method: "POST", path: "/agent-links/clear", body: { sessionUid: "sess-1", expectedGeneration: 1 }, override: { clear: vi.fn(async () => ({ binding: undefined } as never)) }, call: "clear" },
      { method: "POST", path: "/agent-links/observe", body: { sessionUid: "sess-1", expectedGeneration: 1 }, override: { observe: vi.fn(async () => ({ turns: [{ role: "system", text: "x", eventId: "e" }] } as never)) }, call: "observe" },
      { method: "POST", path: "/agent-links/observe", body: { sessionUid: "sess-1", expectedGeneration: 1 }, override: { observe: vi.fn(async () => ({ turns: [{ role: "user", text: "x", eventId: "" }] } as never)) }, call: "observe" },
      { method: "GET", path: "/agent-links/catalog?deviceId=local", override: { catalog: vi.fn(async () => ({ devices: "no", entries: [], directReady: true, commandReady: false } as never)) }, call: "catalog" },
      { method: "GET", path: "/agent-links/catalog?deviceId=local", override: { catalog: vi.fn(async () => ({ devices: [], entries: [{ ...ENTRY, capabilities: { ...ENTRY.capabilities, tiers: { sidebar: "available" } } }], directReady: true, commandReady: false } as never)) }, call: "catalog" },
      { method: "GET", path: "/agent-links/catalog?deviceId=local", override: { catalog: vi.fn(async () => ({ devices: [], entries: [{ ...ENTRY, scope: { ...ENTRY.scope!, app: "chatgpt" } }], directReady: true, commandReady: false } as never)) }, call: "catalog" },
      { method: "POST", path: "/agent-links/targets", body: { sessionUid: "sess-1", deviceId: "local", app: "dsh", query: "" }, override: { targets: vi.fn(async () => ({ targets: [TARGET], complete: "yes" } as never)) }, call: "targets" },
      { method: "POST", path: "/agent-links/targets", body: { sessionUid: "sess-1", deviceId: "local", app: "dsh", query: "" }, override: { targets: vi.fn(async () => ({ targets: [{ ...TARGET, nativeId: "" }], complete: true } as never)) }, call: "targets" },
      { method: "GET", path: "/agent-links/catalog?deviceId=local", override: { catalog: vi.fn(async () => null as never) }, call: "catalog" },
    ];
    for (const scenario of scenarios) {
      const ports = makePorts(scenario.override);
      const result = await invoke(
        { method: scenario.method, path: scenario.path, ...(scenario.body ? { body: scenario.body } : {}) },
        ports,
      );
      const reply = expectError(result, 500, "AGENT_LINK_BAD_RESPONSE");
      expect(reply.error?.message).toBe("智能体接入服务返回了无法识别的结果。");
      expect(JSON.stringify(reply)).not.toContain("TOPSECRET");
      expectOnlyCalled(ports, [scenario.call]);
    }
  });

  it("drops extra top-level and entry fields from catalog output while preserving the contract shape", async () => {
    const ports = makePorts({
      catalog: vi.fn(async () => ({
        devices: [{ deviceId: "local", label: "本机", online: true, token: "TOPSECRET_DEVICE" }],
        entries: [{ ...ENTRY, secret: "TOPSECRET_ENTRY", capabilities: { ...ENTRY.capabilities, secret: "TOPSECRET_CAPS" } }],
        directReady: true,
        commandReady: false,
        internal: "TOPSECRET_TOP",
      } as unknown as LinkCatalog)),
    });
    const result = await invoke({ method: "GET", path: "/agent-links/catalog?deviceId=local" }, ports);
    const reply = expectOk(result, CATALOG);
    expect(JSON.stringify(reply)).not.toContain("TOPSECRET");
    expect(Object.keys(reply.data as object).sort()).toEqual(["commandReady", "devices", "directReady", "entries"]);
    const entry = (reply.data as LinkCatalog).entries[0]!;
    expect(Object.keys(entry).sort()).toEqual(
      ["app", "capabilities", "dataDir", "databasePath", "detail", "executable", "indexPath", "installed", "recommended", "scope", "version"].filter((key) => key in entry).sort(),
    );
  });

  it("rejects a non-object ports object with 503 rather than throwing", async () => {
    for (const bad of [null, "ports", 42, true] as unknown[]) {
      const result = await invoke(
        { method: "GET", path: "/agent-links/catalog?deviceId=local" },
        bad as AgentLinkRoutePorts,
      );
      expectError(result, 503, "AGENT_LINK_UNAVAILABLE");
    }
  });
});

describe("pure native local path validator", () => {
  it("accepts only safe Windows drive-absolute local paths", () => {
    const valid = [
      "C:\\",
      "C:/",
      "C:\\Users\\me\\work",
      "C:/Users/me/work/",
      "C:\\Program Files\\SuperFish Work",
      "C:\\repo\\.hidden\\app",
      "D:\\synthetic-work\\中文 目录\\演示",
      `C:\\${"a".repeat(1021)}`,
    ];
    for (const path of valid) expect(isAgentLinkLocalPath(path, "win32"), path).toBe(true);

    const invalid = [
      "",
      "C:",
      "C:relative",
      "relative",
      ".\\work",
      "..\\work",
      "/tmp/work",
      "\\work",
      "\\\\server\\share",
      "//server/share",
      "\\\\.\\pipe\\x",
      "\\\\?\\C:\\x",
      "C:\\work\\..\\other",
      "C:\\work\\.\\other",
      "C:\\work\\\\nested",
      "C:\\work\\NUL",
      "C:\\work\\con.txt",
      "C:\\work\\b:c",
      "C:\\work\\file.",
      "C:\\work\\file ",
      "C:\\work\\a*b",
      "C:\\work\\a\u0000b",
      "C:\\work\\a\nb",
      "C:\\work\\.ssh\\x",
      "C:\\work\\id_rsa",
      "C:\\work\\server.pem",
      "C:\\work\\.env",
      "C:\\work\\.env.local",
      "C:\\work\\.config\\gcloud",
      "C:\\work\\.config\\gh",
      "C:\\work\\.git\\config",
      "C:\\work\\cookies",
      "C:\\work\\Login Data",
      `C:\\${"a".repeat(1022)}`,
    ];
    for (const path of invalid) expect(isAgentLinkLocalPath(path, "win32"), path).toBe(false);
  });

  it("uses POSIX absolute-only semantics on non-Windows platforms", () => {
    for (const path of ["/", "/home/me/work", "/home/me/work/", "/repo/.hidden/app"]) {
      expect(isAgentLinkLocalPath(path, "linux"), path).toBe(true);
    }
    for (const path of [
      "",
      "relative",
      "./work",
      "//host/share",
      "/home/../etc",
      "/home//me",
      "/home\\me",
      "/home/me/.ssh/key",
      "/home/me/id_rsa",
      "/home/me/.env",
      "/home/me/cookies",
      "/home/me/.config/gcloud",
      "/home/me/key.pem",
      `/home/${"a".repeat(1020)}`,
    ]) {
      expect(isAgentLinkLocalPath(path, "linux"), path).toBe(false);
    }
  });

  it("exports the documented subpath prefix", () => {
    expect(AGENT_LINKS_ROUTE_PREFIX).toBe("/agent-links");
  });
});
