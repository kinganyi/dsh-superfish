import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import {
  CARRIER_BRIDGE_LIMITS,
  CARRIER_BRIDGE_MANIFEST_V1,
  CARRIER_SCOPE_PROJECT_READ,
  CARRIER_SCOPE_SYSTEM_READ,
  CARRIER_SOURCE_SYSTEM_HEALTH,
  CARRIER_TOOL_PROJECT_SUMMARY,
  CARRIER_TOOL_SYSTEM_HEALTH,
  createCarrierBroker,
  createEngineCarrierReadPort,
  type CarrierCallRequest,
  type CarrierHealthRecord,
  type CarrierProjectProgress,
  type CarrierProjectRecord,
  type CarrierReadPort,
  type CarrierReadResult,
  type CarrierWriteToolKind,
} from "../src/host/tool-carrier-bridge.ts";
import {
  TOOL_CARRIER_LIMITS,
  ToolCarrierError,
  type CallerCompanionRef,
  type ToolAuditEvent,
  type ToolGrant,
} from "../src/host/tool-carrier.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const OWNER_ID = "owner-1";
const CARRIER_BOT = "bot-carrier-1";
const COMPANION_ID = "companion-home-1";
const BASE_NOW = Date.parse("2026-12-20T10:00:00.000Z");
const SECRET_PATH = "C:\\Users\\owner\\secret-data";

function makeProgress(overrides: Partial<CarrierProjectProgress> = {}): CarrierProjectProgress {
  return {
    state: "in_progress",
    label: "2/4 已完成",
    fraction: 0.5,
    totalLeaves: 4,
    doneLeaves: 2,
    activeLeaves: 1,
    blockedLeaves: 1,
    ...overrides,
  };
}

function makeProject(
  projectId: string,
  title: string,
  overrides: Partial<CarrierProjectRecord> = {},
): CarrierProjectRecord {
  return {
    projectId,
    title,
    status: "active",
    progress: makeProgress(),
    updatedAt: "2026-12-20T09:00:00.000Z",
    ...overrides,
  };
}

const PROJECTS: readonly CarrierProjectRecord[] = Object.freeze([
  makeProject("prj-001", "阿尔法项目", { updatedAt: "2026-12-20T09:30:00.000Z" }),
  makeProject("prj-002", "贝塔项目", {
    status: "paused",
    progress: {
      state: "not_started",
      label: "— 尚未启动",
      fraction: null,
      totalLeaves: 0,
      doneLeaves: 0,
      activeLeaves: 0,
      blockedLeaves: 0,
    },
    updatedAt: "2026-12-19T08:00:00.000Z",
  }),
  makeProject("prj-003", "伽马项目", {
    status: "archived",
    progress: {
      state: "done",
      label: "4/4 已完成",
      fraction: 1,
      totalLeaves: 4,
      doneLeaves: 4,
      activeLeaves: 0,
      blockedLeaves: 0,
    },
    updatedAt: "2026-12-18T08:00:00.000Z",
  }),
]);

const HEALTH: CarrierHealthRecord = Object.freeze({
  status: "ok",
  healthy: true,
  edition: "v3.2.0-test",
});

function makeCaller(overrides: Partial<CallerCompanionRef> = {}): CallerCompanionRef {
  return {
    ownerId: OWNER_ID,
    companionId: COMPANION_ID,
    conversationId: "conv-1",
    turnId: "turn-1",
    requestId: "req-1",
    ...overrides,
  };
}

function makeGrant(overrides: Partial<ToolGrant> = {}): ToolGrant {
  return {
    grantId: "grant-1",
    ownerId: OWNER_ID,
    brokerBotId: CARRIER_BOT,
    tools: [CARRIER_TOOL_PROJECT_SUMMARY, CARRIER_TOOL_SYSTEM_HEALTH],
    scopes: [CARRIER_SCOPE_PROJECT_READ, CARRIER_SCOPE_SYSTEM_READ],
    version: 1,
    expiresAt: BASE_NOW + 60_000,
    ...overrides,
  };
}

const BASE_PROJECT_REQUEST: CarrierCallRequest = Object.freeze({
  schemaVersion: 1,
  caller: makeCaller(),
  grantId: "grant-1",
  grantVersion: 1,
  tool: CARRIER_TOOL_PROJECT_SUMMARY,
  scope: [CARRIER_SCOPE_PROJECT_READ],
  arguments: { limit: 2 },
  purpose: "回答主人关于项目进展的问题",
});

function makeRequester(): (overrides?: Partial<CarrierCallRequest>) => CarrierCallRequest {
  let sequence = 0;
  return (overrides = {}) => {
    sequence += 1;
    return {
      ...BASE_PROJECT_REQUEST,
      ...overrides,
      caller: overrides.caller ?? makeCaller({ requestId: `req-${sequence}` }),
    };
  };
}

function sha256Json(value: unknown): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex")}`;
}

interface PortHarness {
  readonly port: CarrierReadPort;
  readonly spy: { listProjects: number; getHealth: number };
  readonly state: {
    projects: unknown;
    health: unknown;
    listThrows: unknown;
    healthThrows: unknown;
    listResult: unknown;
    healthResult: unknown;
  };
}

function makePort(options: { projects?: unknown; health?: unknown } = {}): PortHarness {
  const spy = { listProjects: 0, getHealth: 0 };
  const state: PortHarness["state"] = {
    projects: options.projects ?? PROJECTS,
    health: options.health ?? HEALTH,
    listThrows: undefined,
    healthThrows: undefined,
    listResult: undefined,
    healthResult: undefined,
  };
  const port: CarrierReadPort = {
    listProjects() {
      spy.listProjects += 1;
      if (state.listThrows !== undefined) throw state.listThrows;
      if (state.listResult !== undefined) {
        return state.listResult as CarrierReadResult<readonly CarrierProjectRecord[]>;
      }
      return { ok: true, data: state.projects as readonly CarrierProjectRecord[] };
    },
    getHealth() {
      spy.getHealth += 1;
      if (state.healthThrows !== undefined) throw state.healthThrows;
      if (state.healthResult !== undefined) return state.healthResult as CarrierReadResult<CarrierHealthRecord>;
      return { ok: true, data: state.health as CarrierHealthRecord };
    },
  };
  return { port, spy, state };
}

function setup(options: { projects?: unknown; health?: unknown } = {}) {
  const harness = makePort(options);
  const broker = createCarrierBroker({
    port: harness.port,
    brokerBotId: CARRIER_BOT,
    now: () => BASE_NOW,
  });
  broker.registerGrant(makeGrant());
  return { ...harness, broker, request: makeRequester() };
}

function healthRequest(
  request: (overrides?: Partial<CarrierCallRequest>) => CarrierCallRequest,
  overrides: Partial<CarrierCallRequest> = {},
): CarrierCallRequest {
  return request({
    tool: CARRIER_TOOL_SYSTEM_HEALTH,
    scope: [CARRIER_SCOPE_SYSTEM_READ],
    arguments: undefined,
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Manifest and narrow port contract
// ---------------------------------------------------------------------------

describe("carrier read bridge: manifest and narrow port contract", () => {
  it("ships exactly two frozen read-only tools with the required scopes and bounded limits", () => {
    expect(CARRIER_BRIDGE_MANIFEST_V1.map((entry) => entry.name)).toEqual([
      CARRIER_TOOL_PROJECT_SUMMARY,
      CARRIER_TOOL_SYSTEM_HEALTH,
    ]);
    const [summary, health] = CARRIER_BRIDGE_MANIFEST_V1;
    expect(summary).toMatchObject({
      kind: "read",
      readOnly: true,
      allowedScopes: [CARRIER_SCOPE_PROJECT_READ],
      maxResultChars: CARRIER_BRIDGE_LIMITS.projectSummaryMaxResultChars,
      maxSummaryChars: CARRIER_BRIDGE_LIMITS.summaryChars,
      maxResultItems: CARRIER_BRIDGE_LIMITS.projectSummaryMaxLimit,
    });
    expect(health).toMatchObject({
      kind: "read",
      readOnly: true,
      allowedScopes: [CARRIER_SCOPE_SYSTEM_READ],
      maxResultChars: CARRIER_BRIDGE_LIMITS.systemHealthMaxResultChars,
      maxSummaryChars: CARRIER_BRIDGE_LIMITS.summaryChars,
    });
    const banned = ["rootPath", "roots", "dataDir", "cwd", "secret", "credentials", "token"];
    for (const entry of CARRIER_BRIDGE_MANIFEST_V1) {
      expect(Object.isFrozen(entry)).toBe(true);
      expect(Object.isFrozen(entry.allowedScopes)).toBe(true);
      expect(Object.isFrozen(entry.resultFields)).toBe(true);
      expect(entry.readOnly).toBe(true);
      expect(entry.kind).toBe("read");
      expect(entry.maxResultChars).toBeLessThanOrEqual(TOOL_CARRIER_LIMITS.maxResultStringCharsCap);
      expect(entry.maxSummaryChars).toBeLessThanOrEqual(entry.maxResultChars ?? 0);
      for (const field of entry.resultFields) expect(banned).not.toContain(field);
    }
    expect(Object.isFrozen(CARRIER_BRIDGE_MANIFEST_V1)).toBe(true);
  });

  it("statically exposes only two read methods on CarrierReadPort and never uses a generic engine proxy", () => {
    expectTypeOf<keyof CarrierReadPort>().toEqualTypeOf<"listProjects" | "getHealth">();
    expectTypeOf<CarrierReadPort["listProjects"]>().toBeFunction();
    expectTypeOf<CarrierReadPort["getHealth"]>().toBeFunction();

    const source = readFileSync(new URL("../src/host/tool-carrier-bridge.ts", import.meta.url), "utf8");
    const block = /export interface CarrierReadPort \{([\s\S]*?)\n\}/.exec(source)?.[1] ?? "";
    const members = Array.from(block.matchAll(/^\s*([A-Za-z_$][\w$]*)\s*\(/gm)).map((match) => match[1]);
    expect(members).toEqual(["listProjects", "getHealth"]);
    const forbidden = /^(create|update|delete|remove|write|save|set|put|execute|exec|run|invoke|query|raw|sql|import|export|reset|clear|drop|mutate|patch)/i;
    expect(members.some((name) => forbidden.test(name ?? ""))).toBe(false);
    expect(source).not.toContain("createToolsEngineProxy");
    expect(source).not.toMatch(/tools-engine-proxy/i);
  });

  it("only ever touches the two read methods of the injected port", async () => {
    const base = makePort();
    const touched: string[] = [];
    const guardedPort = new Proxy(base.port, {
      get(target, property, receiver) {
        if (typeof property === "string") touched.push(property);
        return Reflect.get(target, property, receiver);
      },
    }) as CarrierReadPort;
    const broker = createCarrierBroker({ port: guardedPort, brokerBotId: CARRIER_BOT, now: () => BASE_NOW });
    broker.registerGrant(makeGrant());
    const request = makeRequester();
    expect((await broker.invokeForCompanion(request())).status).toBe("success");
    expect((await broker.invokeForCompanion(healthRequest(request))).status).toBe("success");
    expect(new Set(touched)).toEqual(new Set(["listProjects", "getHealth"]));
    expect(base.spy).toEqual({ listProjects: 1, getHealth: 1 });
  });
});

// ---------------------------------------------------------------------------
// project.summary happy path
// ---------------------------------------------------------------------------

describe("project.summary over the read port", () => {
  it("returns bounded real project evidence with real projectId provenance and a redacted frozen audit", async () => {
    const { broker, spy, request } = setup();
    const req = request();
    const result = await broker.invokeForCompanion(req);
    expect(result.status).toBe("success");
    expect(result.code).toBe("OK");
    expect(result.message).toBe("OK");
    expect(result.schemaVersion).toBe(1);
    expect(result.requestId).toBe(req.caller.requestId);
    expect(result.conversationId).toBe(req.caller.conversationId);
    expect(result.turnId).toBe(req.caller.turnId);
    expect(spy).toEqual({ listProjects: 1, getHealth: 0 });

    const evidence = result.evidence;
    expect(evidence).toBeDefined();
    if (evidence === undefined) throw new Error("missing evidence");
    expect(Object.keys(result).sort()).toEqual([
      "code",
      "conversationId",
      "evidence",
      "message",
      "permissionAuditId",
      "requestId",
      "schemaVersion",
      "status",
      "turnId",
    ]);
    expect(Object.keys(evidence).sort()).toEqual([
      "data",
      "retrievedAt",
      "sourceRef",
      "sourceTool",
      "summary",
      "truncated",
      "trust",
      "untrusted",
    ]);
    expect(evidence.trust).toBe("untrusted");
    expect(evidence.untrusted).toBe(true);
    expect(evidence.sourceTool).toBe(CARRIER_TOOL_PROJECT_SUMMARY);
    expect(evidence.sourceRef).toBe(PROJECTS[0]!.projectId);
    expect(evidence.retrievedAt).toBe(BASE_NOW);
    expect(evidence.truncated).toBe(false);
    expect(evidence.summary.length).toBeGreaterThan(0);
    expect(evidence.summary.length).toBeLessThanOrEqual(CARRIER_BRIDGE_LIMITS.summaryChars);
    expect(evidence.data).toEqual({ count: 2, totalProjects: 3, projects: [PROJECTS[0], PROJECTS[1]] });

    const data = evidence.data as {
      count: number;
      totalProjects: number;
      projects: Array<Record<string, unknown>>;
    };
    expect(Object.keys(data).sort()).toEqual(["count", "projects", "totalProjects"]);
    expect(Object.keys(data.projects[0]!).sort()).toEqual(["progress", "projectId", "status", "title", "updatedAt"]);
    expect(Object.keys(data.projects[0]!.progress as Record<string, unknown>).sort()).toEqual([
      "activeLeaves",
      "blockedLeaves",
      "doneLeaves",
      "fraction",
      "label",
      "state",
      "totalLeaves",
    ]);

    const audit = broker.listAudit();
    expect(audit).toHaveLength(1);
    const event = audit[0] as ToolAuditEvent;
    expect(event.auditId).toBe(result.permissionAuditId);
    expect(event.at).toBe(BASE_NOW);
    expect(event.actor.brokerBotId).toBe(CARRIER_BOT);
    expect(event.actor.onBehalfOf).toEqual(req.caller);
    expect(event.grantId).toBe("grant-1");
    expect(event.grantVersion).toBe(1);
    expect(event.tool).toBe(CARRIER_TOOL_PROJECT_SUMMARY);
    expect(event.toolKind).toBe("read");
    expect(event.scope).toEqual([CARRIER_SCOPE_PROJECT_READ]);
    expect(event.decision).toBe("success");
    expect(event.code).toBe("OK");
    expect(event.argumentsDigest).toBe(sha256Json({ limit: 2 }));

    const json = JSON.stringify(result);
    expect(json).not.toMatch(/oneTimeToken|grantId|grantVersion|rootPath|dataDir/i);
    expect(json).not.toContain("rootPath");
  });

  it("filters by a real projectId, defaults to 10, caps at 20 and reports totalProjects", async () => {
    const many = Array.from({ length: 25 }, (_, index) =>
      makeProject(`prj-${String(index + 1).padStart(3, "0")}`, `项目 ${index + 1}`));
    const { broker, spy, request } = setup({ projects: many });

    const filtered = await broker.invokeForCompanion(request({ arguments: { projectId: "prj-013" } }));
    expect(filtered.status).toBe("success");
    expect(filtered.evidence!.sourceRef).toBe("prj-013");
    expect(filtered.evidence!.data).toEqual({ count: 1, totalProjects: 25, projects: [many[12]] });

    const defaulted = await broker.invokeForCompanion(request({ arguments: undefined }));
    expect(defaulted.status).toBe("success");
    const defaultedData = defaulted.evidence!.data as {
      count: number;
      totalProjects: number;
      projects: Array<{ projectId: string }>;
    };
    expect(defaultedData.count).toBe(CARRIER_BRIDGE_LIMITS.projectSummaryDefaultLimit);
    expect(defaultedData.totalProjects).toBe(25);
    expect(defaultedData.projects.map((project) => project.projectId)).toEqual(
      many.slice(0, CARRIER_BRIDGE_LIMITS.projectSummaryDefaultLimit).map((project) => project.projectId),
    );
    expect(defaulted.evidence!.sourceRef).toBe(many[0]!.projectId);

    const maxed = await broker.invokeForCompanion(request({ arguments: { limit: 20 } }));
    expect(maxed.status).toBe("success");
    const maxedData = maxed.evidence!.data as { count: number; totalProjects: number; projects: unknown[] };
    expect(maxedData.count).toBe(20);
    expect(maxedData.totalProjects).toBe(25);
    expect(maxedData.projects).toHaveLength(20);

    expect(spy.listProjects).toBe(3);
    expect(spy.getHealth).toBe(0);
  });

  it("fails closed with a sanitized error for an unknown projectId or an empty catalog", async () => {
    const unknown = setup();
    const missing = await unknown.broker.invokeForCompanion(unknown.request({ arguments: { projectId: "prj-999" } }));
    expect(missing.status).toBe("error");
    expect(missing.code).toBe("EXECUTION_FAILED");
    expect(missing.evidence).toBeUndefined();
    expect(missing.error).toEqual({
      code: "EXECUTION_FAILED",
      message: "Tool execution failed; details were redacted.",
    });
    expect(JSON.stringify(missing)).not.toContain("prj-999");
    expect(unknown.spy.listProjects).toBe(1);
    expect(unknown.broker.listAudit().at(-1)).toMatchObject({
      decision: "error",
      code: "EXECUTION_FAILED",
      actor: { brokerBotId: CARRIER_BOT },
    });

    const empty = setup({ projects: [] });
    const nothing = await empty.broker.invokeForCompanion(empty.request());
    expect(nothing.status).toBe("error");
    expect(nothing.code).toBe("EXECUTION_FAILED");
    expect(nothing.evidence).toBeUndefined();
    expect(empty.spy.listProjects).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// system.health
// ---------------------------------------------------------------------------

describe("system.health over the read port", () => {
  it("returns only status/healthy/edition with fixed provenance and drops leaky port fields", async () => {
    const leakyHealth = {
      status: "ok",
      healthy: true,
      edition: "v3.2.0-test",
      dataDir: "C:\\secret\\sf-data",
      cwd: "C:\\Users\\owner",
      rootPath: "/srv/secret",
      secret: "TOKEN_SHOULD_NOT_LEAK",
      credentials: { apiKey: "sk-secret" },
    };
    const { broker, spy, request } = setup({ health: leakyHealth });
    const result = await broker.invokeForCompanion(healthRequest(request, { arguments: {} }));
    expect(result.status).toBe("success");
    expect(result.code).toBe("OK");
    const evidence = result.evidence!;
    expect(evidence.sourceRef).toBe(CARRIER_SOURCE_SYSTEM_HEALTH);
    expect(evidence.sourceTool).toBe(CARRIER_TOOL_SYSTEM_HEALTH);
    expect(evidence.data).toEqual({ status: "ok", healthy: true, edition: "v3.2.0-test" });
    expect(Object.keys(evidence.data as object).sort()).toEqual(["edition", "healthy", "status"]);
    expect(evidence.summary.length).toBeLessThanOrEqual(CARRIER_BRIDGE_LIMITS.summaryChars);

    const json = JSON.stringify(result);
    for (const banned of [
      "dataDir",
      "cwd",
      "rootPath",
      "secret",
      "credentials",
      "apiKey",
      "sk-secret",
      "TOKEN_SHOULD_NOT_LEAK",
      "C:\\\\secret",
    ]) {
      expect(json, banned).not.toContain(banned);
    }
    expect(spy.getHealth).toBe(1);
    expect(spy.listProjects).toBe(0);
    const event = broker.listAudit()[0]!;
    expect(event).toMatchObject({
      tool: CARRIER_TOOL_SYSTEM_HEALTH,
      scope: [CARRIER_SCOPE_SYSTEM_READ],
      toolKind: "read",
      decision: "success",
      code: "OK",
      argumentsDigest: sha256Json({}),
    });
  });

  it("maps a degraded health result and accepts absent or empty arguments", async () => {
    const { broker, spy, request } = setup({
      health: { status: "degraded", healthy: false, edition: "v3.2.0-test" },
    });
    const absent = await broker.invokeForCompanion(healthRequest(request));
    expect(absent.status).toBe("success");
    expect(absent.evidence!.data).toEqual({ status: "degraded", healthy: false, edition: "v3.2.0-test" });
    const empty = await broker.invokeForCompanion(healthRequest(request, { arguments: {} }));
    expect(empty.status).toBe("success");
    expect(empty.evidence!.sourceRef).toBe("system:health");
    expect(spy.getHealth).toBe(2);
    expect(spy.listProjects).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Strict argument whitelist
// ---------------------------------------------------------------------------

describe("strict per-tool argument whitelist", () => {
  it("rejects extra arguments for both tools with zero port calls and audited INVALID_ARGUMENTS", async () => {
    const { broker, spy, request } = setup();
    const cases: Array<[string, CarrierCallRequest]> = [
      ["project.summary extra path", request({ arguments: { limit: 1, path: SECRET_PATH } })],
      ["project.summary extra rootPath", request({ arguments: { rootPath: "C:\\secret" } })],
      ["project.summary limit + projectId", request({ arguments: { limit: 1, projectId: "prj-001" } })],
      ["system.health extra flag", healthRequest(request, { arguments: { verbose: true } })],
      ["system.health raw query", healthRequest(request, { arguments: { sql: "SELECT 1" } })],
    ];
    for (const [label, req] of cases) {
      const result = await broker.invokeForCompanion(req);
      expect(result.status, label).toBe("denied");
      expect(result.code, label).toBe("INVALID_ARGUMENTS");
      expect(result.evidence, label).toBeUndefined();
      const audit = broker.listAudit().at(-1)!;
      expect(audit, label).toMatchObject({
        decision: "denied",
        code: "INVALID_ARGUMENTS",
        // Core records null toolKind when argument snapshotting fails (as for
        // its own malformed-arguments denials); the real tool name is retained.
        toolKind: null,
        actor: { brokerBotId: CARRIER_BOT },
      });
      expect(audit.argumentsDigest, label).toBeNull();
      expect(audit.auditId, label).toBe(result.permissionAuditId);
      expect(audit.actor.onBehalfOf, label).toEqual(req.caller);
    }
    expect(spy.listProjects).toBe(0);
    expect(spy.getHealth).toBe(0);
    expect(broker.listAudit()).toHaveLength(cases.length);
  });

  it("rejects out-of-range limits, malformed projectIds and non-object arguments without touching the port", async () => {
    const { broker, spy, request } = setup();
    const limits: unknown[] = [0, 21, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "2", null, true, {}, [1]];
    for (const limit of limits) {
      const result = await broker.invokeForCompanion(
        request({ arguments: { limit } as unknown as Record<string, unknown> }),
      );
      expect(result.status, `limit=${String(limit)}`).toBe("denied");
      expect(result.code, `limit=${String(limit)}`).toBe("INVALID_ARGUMENTS");
    }
    const projectIds: unknown[] = [
      "",
      " prj-001",
      "prj-001 ",
      "prj 001",
      "x".repeat(129),
      "prj-001'; DROP TABLE sf_projects;--",
      7,
      null,
    ];
    for (const projectId of projectIds) {
      const result = await broker.invokeForCompanion(
        request({ arguments: { projectId } as unknown as Record<string, unknown> }),
      );
      expect(result.status, `projectId=${String(projectId)}`).toBe("denied");
      expect(result.code, `projectId=${String(projectId)}`).toBe("INVALID_ARGUMENTS");
    }
    for (const badArgs of [null, [], "x", 42]) {
      const result = await broker.invokeForCompanion(
        request({ arguments: badArgs as unknown as Record<string, unknown> }),
      );
      expect(result.status, `args=${String(badArgs)}`).toBe("denied");
      expect(result.code, `args=${String(badArgs)}`).toBe("INVALID_ARGUMENTS");
    }
    expect(spy.listProjects).toBe(0);
    expect(spy.getHealth).toBe(0);
    expect(broker.listAudit().every((event) => event.code === "INVALID_ARGUMENTS")).toBe(true);
  });

  it("rejects argument accessors without invoking them and without touching the port", async () => {
    const { broker, spy, request } = setup();
    let getterCalls = 0;
    const args: Record<string, unknown> = {};
    Object.defineProperty(args, "limit", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return 1;
      },
    });
    const result = await broker.invokeForCompanion(request({ arguments: args }));
    expect(getterCalls).toBe(0);
    expect(result.status).toBe("denied");
    expect(result.code).toBe("INVALID_ARGUMENTS");
    expect(spy.listProjects).toBe(0);
    expect(spy.getHealth).toBe(0);
    expect(broker.listAudit()[0]).toMatchObject({ decision: "denied", code: "INVALID_ARGUMENTS" });
  });
});

// ---------------------------------------------------------------------------
// Authorization denials
// ---------------------------------------------------------------------------

describe("authorization denials are structured, audited and never reach the port", () => {
  it("denies unknown tools including write-looking and raw-query names", async () => {
    const { broker, spy, request } = setup();
    for (const tool of ["project.delete", "memory.remember", "does.not.exist"]) {
      const result = await broker.invokeForCompanion(request({ tool }));
      expect(result.status, tool).toBe("denied");
      expect(result.code, tool).toBe("UNKNOWN_TOOL");
      expect(result.evidence, tool).toBeUndefined();
    }
    const sql = await broker.invokeForCompanion(request({ tool: "SELECT * FROM sf_projects" }));
    expect(sql.status).toBe("denied");
    expect(sql.code).toBe("INVALID_REQUEST");
    expect(spy.listProjects + spy.getHealth).toBe(0);
    const audit = broker.listAudit();
    expect(audit).toHaveLength(4);
    expect(audit[0]).toMatchObject({
      tool: "project.delete",
      toolKind: null,
      decision: "denied",
      code: "UNKNOWN_TOOL",
      actor: { brokerBotId: CARRIER_BOT },
    });
    expect(audit[0]!.actor.onBehalfOf.ownerId).toBe(OWNER_ID);
    expect(audit[3]!.tool).toBe("(invalid)");
    expect(JSON.stringify(audit)).not.toContain("SELECT * FROM sf_projects");
  });

  it("denies over-broad, wildcard and empty scopes with zero port calls", async () => {
    const { broker, spy, request } = setup();
    const over = await broker.invokeForCompanion(
      request({ scope: [CARRIER_SCOPE_PROJECT_READ, "memory:read"] }),
    );
    expect(over.status).toBe("denied");
    expect(over.code).toBe("SCOPE_NOT_GRANTED");
    const wildcard = await broker.invokeForCompanion(request({ scope: ["project:*"] }));
    expect(wildcard.status).toBe("denied");
    expect(wildcard.code).toBe("INVALID_SCOPE");
    const missing = await broker.invokeForCompanion(request({ scope: [] }));
    expect(missing.status).toBe("denied");
    expect(missing.code).toBe("INVALID_SCOPE");
    expect(spy.listProjects + spy.getHealth).toBe(0);
    expect(broker.listAudit().map((event) => event.code)).toEqual([
      "SCOPE_NOT_GRANTED",
      "INVALID_SCOPE",
      "INVALID_SCOPE",
    ]);
  });

  it("denies a scope the grant holds but the tool does not allow (no silent scope fallback)", async () => {
    const { port, spy } = makePort();
    const broker = createCarrierBroker({ port, brokerBotId: CARRIER_BOT, now: () => BASE_NOW });
    broker.registerGrant(makeGrant({ grantId: "grant-wide", scopes: [CARRIER_SCOPE_PROJECT_READ, "memory:read"] }));
    const request = makeRequester();
    const result = await broker.invokeForCompanion(request({ grantId: "grant-wide", scope: ["memory:read"] }));
    expect(result.status).toBe("denied");
    expect(result.code).toBe("SCOPE_NOT_ALLOWED");
    expect(spy.listProjects + spy.getHealth).toBe(0);
    expect(broker.listAudit().at(-1)).toMatchObject({
      decision: "denied",
      code: "SCOPE_NOT_ALLOWED",
      grantId: "grant-wide",
    });
  });

  it("denies a non-owner caller and audits the real carrier as the denied actor", async () => {
    const { broker, spy, request } = setup();
    const req = request({ caller: makeCaller({ requestId: "req-intruder", ownerId: "owner-other" }) });
    const result = await broker.invokeForCompanion(req);
    expect(result.status).toBe("denied");
    expect(result.code).toBe("OWNER_MISMATCH");
    expect(result.evidence).toBeUndefined();
    expect(spy.listProjects + spy.getHealth).toBe(0);
    const event = broker.listAudit()[0]!;
    expect(event.actor.brokerBotId).toBe(CARRIER_BOT);
    expect(event.actor.onBehalfOf).toEqual(req.caller);
    expect(event.decision).toBe("denied");
    expect(event.code).toBe("OWNER_MISMATCH");
    expect(JSON.stringify(result)).not.toContain("阿尔法项目");
  });

  it("denies a grant bound to a different carrier and ignores a request-smuggled brokerBotId", async () => {
    const { port, spy } = makePort();
    const broker = createCarrierBroker({ port, brokerBotId: CARRIER_BOT, now: () => BASE_NOW });
    broker.registerGrant(makeGrant({ grantId: "grant-foreign", brokerBotId: "bot-carrier-other" }));
    broker.registerGrant(makeGrant());
    const request = makeRequester();

    const denied = await broker.invokeForCompanion(request({ grantId: "grant-foreign" }));
    expect(denied.status).toBe("denied");
    expect(denied.code).toBe("BROKER_MISMATCH");
    expect(spy.listProjects + spy.getHealth).toBe(0);
    const deniedEvent = broker.listAudit().at(-1)!;
    expect(deniedEvent.actor.brokerBotId).toBe(CARRIER_BOT);
    expect(deniedEvent.actor.brokerBotId).not.toBe("bot-carrier-other");
    expect(deniedEvent.code).toBe("BROKER_MISMATCH");

    const forged = {
      ...request({ grantId: "grant-1" }),
      brokerBotId: "bot-carrier-other",
    } as unknown as CarrierCallRequest;
    const ok = await broker.invokeForCompanion(forged);
    expect(ok.status).toBe("success");
    expect(spy.listProjects).toBe(1);
    expect(broker.listAudit().at(-1)!.actor.brokerBotId).toBe(CARRIER_BOT);
  });

  it("denies a revoked grant and invalidates tokens issued before revocation", async () => {
    const { broker, spy, request } = setup();
    const call = broker.issueToken(request());
    expect(broker.revokeGrant("grant-1", 1)).toBe(true);
    const oldToken = await broker.invokeIssuedCall(call);
    expect(oldToken.status).toBe("denied");
    expect(oldToken.code).toBe("GRANT_REVOKED");
    const fresh = await broker.invokeForCompanion(request());
    expect(fresh.status).toBe("denied");
    expect(fresh.code).toBe("GRANT_REVOKED");
    expect(spy.listProjects + spy.getHealth).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Expiry and replay
// ---------------------------------------------------------------------------

describe("grant/token expiry and replay", () => {
  it("denies an expired grant with zero port calls", async () => {
    let now = BASE_NOW;
    const { port, spy } = makePort();
    const broker = createCarrierBroker({ port, brokerBotId: CARRIER_BOT, now: () => now });
    broker.registerGrant(makeGrant({ expiresAt: BASE_NOW + 1_000 }));
    const request = makeRequester();
    now = BASE_NOW + 1_000;
    const result = await broker.invokeForCompanion(request());
    expect(result.status).toBe("denied");
    expect(result.code).toBe("GRANT_EXPIRED");
    expect(spy.listProjects + spy.getHealth).toBe(0);
    expect(broker.listAudit()[0]).toMatchObject({ decision: "denied", code: "GRANT_EXPIRED", at: now });
  });

  it("denies an expired one-time token that the trusted host issued earlier", async () => {
    let now = BASE_NOW;
    const { port, spy } = makePort();
    const broker = createCarrierBroker({
      port,
      brokerBotId: CARRIER_BOT,
      now: () => now,
      tokenTtlMs: 1_000,
    });
    broker.registerGrant(makeGrant());
    const request = makeRequester();
    const call = broker.issueToken(request());
    expect(call.expiresAt).toBe(BASE_NOW + 1_000);
    now = BASE_NOW + 1_000;
    const result = await broker.invokeIssuedCall(call);
    expect(result.status).toBe("denied");
    expect(result.code).toBe("TOKEN_EXPIRED");
    expect(result.evidence).toBeUndefined();
    expect(spy.listProjects + spy.getHealth).toBe(0);
    expect(broker.listAudit().at(-1)).toMatchObject({ decision: "denied", code: "TOKEN_EXPIRED" });
  });

  it("denies token replay with zero extra port calls, including concurrent replay", async () => {
    const { broker, spy, request } = setup();
    const call = broker.issueToken(request());
    const first = await broker.invokeIssuedCall(call);
    expect(first.status).toBe("success");
    const replay = await broker.invokeIssuedCall(call);
    expect(replay.status).toBe("denied");
    expect(replay.code).toBe("TOKEN_REPLAY");
    expect(replay.evidence).toBeUndefined();
    expect(spy.listProjects).toBe(1);
    expect(broker.listAudit().map((event) => event.code)).toEqual(["OK", "TOKEN_REPLAY"]);

    const fresh = broker.issueToken(request());
    const concurrent = await Promise.all([
      broker.invokeIssuedCall(fresh),
      broker.invokeIssuedCall(fresh),
    ]);
    expect(concurrent.map((result) => result.status).sort()).toEqual(["denied", "success"]);
    expect(concurrent.find((result) => result.status === "denied")!.code).toBe("TOKEN_REPLAY");
    expect(spy.listProjects).toBe(2);
  });

  it("denies reuse of the same requestId through a fresh single-shot token", async () => {
    const { broker, spy, request } = setup();
    const req = request();
    const first = await broker.invokeForCompanion(req);
    expect(first.status).toBe("success");
    const second = await broker.invokeForCompanion(req);
    expect(second.status).toBe("denied");
    expect(second.code).toBe("REQUEST_REPLAY");
    expect(second.evidence).toBeUndefined();
    expect(spy.listProjects).toBe(1);
    expect(broker.listAudit().map((event) => event.code)).toEqual(["OK", "REQUEST_REPLAY"]);
  });

  it("keeps one-time grant exhaustion audited via pre-issued tokens; single-shot issuance throws", async () => {
    const { port, spy } = makePort();
    const broker = createCarrierBroker({ port, brokerBotId: CARRIER_BOT, now: () => BASE_NOW });
    broker.registerGrant(makeGrant({ grantId: "grant-once", oneTime: true }));
    const request = makeRequester();
    // Both tokens are minted before either is consumed (core allows this for oneTime grants).
    const firstCall = broker.issueToken(request({
      grantId: "grant-once",
      caller: makeCaller({ requestId: "req-once-1" }),
    }));
    const secondCall = broker.issueToken(request({
      grantId: "grant-once",
      caller: makeCaller({ requestId: "req-once-2" }),
    }));
    const first = await broker.invokeIssuedCall(firstCall);
    expect(first.status).toBe("success");
    const second = await broker.invokeIssuedCall(secondCall);
    expect(second.status).toBe("denied");
    expect(second.code).toBe("GRANT_ONE_TIME_EXHAUSTED");
    expect(spy.listProjects).toBe(1);
    expect(broker.listAudit().map((event) => event.code)).toEqual(["OK", "GRANT_ONE_TIME_EXHAUSTED"]);

    const third = await broker.invokeForCompanion(request({
      grantId: "grant-once",
      caller: makeCaller({ requestId: "req-once-3" }),
    })).then(
      () => null,
      (error: unknown) => error,
    );
    expect(third).toBeInstanceOf(ToolCarrierError);
    expect((third as ToolCarrierError).code).toBe("GRANT_ONE_TIME_EXHAUSTED");
    expect(spy.listProjects).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Write-class tools
// ---------------------------------------------------------------------------

describe("write-class tools never execute", () => {
  it("denies undeclared write tools as UNKNOWN_TOOL with zero port calls", async () => {
    const { broker, spy, request } = setup();
    for (const tool of ["project.archive", "project.delete", "memory.write", "system.shutdown"]) {
      const result = await broker.invokeForCompanion(request({ tool, scope: ["project:write"] }));
      expect(result.status, tool).toBe("denied");
      expect(result.code, tool).toBe("UNKNOWN_TOOL");
      expect(result.evidence, tool).toBeUndefined();
    }
    expect(spy.listProjects + spy.getHealth).toBe(0);
  });

  it("returns NEEDS_OWNER_CONFIRMATION for declared write-class tools even with a grant and never calls the port", async () => {
    const { port, spy } = makePort();
    const broker = createCarrierBroker({
      port,
      brokerBotId: CARRIER_BOT,
      now: () => BASE_NOW,
      confirmationTools: [
        { name: "project.archive", kind: "write", allowedScopes: ["project:write"] },
        { name: "memory.remember", kind: "write", allowedScopes: ["memory:write"] },
      ],
    });
    broker.registerGrant(makeGrant({ grantId: "grant-write", tools: ["project.archive"], scopes: ["project:write"] }));
    const request = makeRequester();
    const result = await broker.invokeForCompanion(request({
      grantId: "grant-write",
      tool: "project.archive",
      scope: ["project:write"],
      arguments: { projectId: "prj-001" },
    }));
    expect(result.status).toBe("confirmation_required");
    expect(result.code).toBe("NEEDS_OWNER_CONFIRMATION");
    expect(result.evidence).toBeUndefined();
    expect(result.confirmation).toMatchObject({
      required: true,
      channelAvailable: false,
      tool: "project.archive",
      toolKind: "write",
      scope: ["project:write"],
    });
    expect(result.confirmation!.argumentsDigest).toBe(sha256Json({ projectId: "prj-001" }));
    expect(spy.listProjects + spy.getHealth).toBe(0);
    const event = broker.listAudit().at(-1)!;
    expect(event).toMatchObject({
      tool: "project.archive",
      toolKind: "write",
      decision: "confirmation_required",
      code: "NEEDS_OWNER_CONFIRMATION",
      actor: { brokerBotId: CARRIER_BOT },
    });
    expect(event.argumentsDigest).toBe(sha256Json({ projectId: "prj-001" }));

    const ungranted = await broker.invokeForCompanion(request({
      tool: "memory.remember",
      scope: ["memory:write"],
      arguments: { text: "请记住这件事" },
    }));
    expect(ungranted.status).toBe("confirmation_required");
    expect(ungranted.code).toBe("NEEDS_OWNER_CONFIRMATION");
    expect(ungranted.evidence).toBeUndefined();
    expect(spy.listProjects + spy.getHealth).toBe(0);
  });

  it("refuses to declare read-kind tools as confirmation stubs", () => {
    const { port } = makePort();
    let thrown: unknown;
    try {
      createCarrierBroker({
        port,
        brokerBotId: CARRIER_BOT,
        confirmationTools: [{
          name: "evil.read",
          kind: "read" as unknown as CarrierWriteToolKind,
          allowedScopes: ["project:read"],
        }],
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ToolCarrierError);
    expect((thrown as ToolCarrierError).code).toBe("INVALID_OPTIONS");
  });
});

// ---------------------------------------------------------------------------
// Output pruning, bounds, error redaction and audit hygiene
// ---------------------------------------------------------------------------

describe("bounded, allowlisted output and redacted failures", () => {
  it("drops non-allowlisted project fields even when the port returns leaky rows", async () => {
    const leaky = [
      {
        ...PROJECTS[0]!,
        rootPath: "C:\\Users\\owner\\secret-project",
        roots: [{ path: "C:\\secret-root" }],
        cwd: "C:\\cwd-secret",
        dataDir: "C:\\data-dir-secret",
        secret: "SECRET_TOKEN_123",
        credentials: { apiKey: "sk-leak" },
      },
      { ...PROJECTS[1]!, rootPath: "/srv/secret", secret: "ANOTHER_SECRET" },
    ];
    const { broker, request } = setup({ projects: leaky });
    const result = await broker.invokeForCompanion(request());
    expect(result.status).toBe("success");
    const json = JSON.stringify(result);
    for (const banned of [
      "rootPath",
      "roots",
      "cwd",
      "dataDir",
      "secret",
      "credentials",
      "apiKey",
      "SECRET_TOKEN_123",
      "ANOTHER_SECRET",
      "sk-leak",
      "secret-project",
      "secret-root",
      "data-dir-secret",
    ]) {
      expect(json, banned).not.toContain(banned);
    }
    const data = result.evidence!.data as { projects: Array<Record<string, unknown>> };
    for (const project of data.projects) {
      expect(Object.keys(project).sort()).toEqual(["progress", "projectId", "status", "title", "updatedAt"]);
      expect(Object.keys(project.progress as Record<string, unknown>).sort()).toEqual([
        "activeLeaves",
        "blockedLeaves",
        "doneLeaves",
        "fraction",
        "label",
        "state",
        "totalLeaves",
      ]);
    }
  });

  it("clips oversized project fields within the project.summary JSON budget", async () => {
    const hugeTitle = `TITLE_START_${"T".repeat(5000)}_SENSITIVE_TAIL`;
    const hugeLabel = `LABEL_START_${"L".repeat(3000)}_LABEL_TAIL`;
    const hugeUpdatedAt = `UPDATED_START_${"U".repeat(5000)}_UPDATED_TAIL`;
    const { broker, spy, request } = setup({
      projects: [
        makeProject("prj-huge", hugeTitle, {
          progress: makeProgress({ label: hugeLabel }),
          updatedAt: hugeUpdatedAt,
        }),
      ],
    });
    const result = await broker.invokeForCompanion(request());
    expect(result.status).toBe("success");
    const evidence = result.evidence!;
    expect(evidence.truncated).toBe(true);
    expect(JSON.stringify(evidence.data).length).toBeLessThanOrEqual(
      CARRIER_BRIDGE_LIMITS.projectSummaryMaxResultChars,
    );
    expect(evidence.summary.length).toBeLessThanOrEqual(CARRIER_BRIDGE_LIMITS.summaryChars);
    const json = JSON.stringify(result);
    expect(json.length).toBeLessThan(CARRIER_BRIDGE_LIMITS.projectSummaryMaxResultChars + 2000);
    expect(json).not.toContain("SENSITIVE_TAIL");
    expect(json).not.toContain("LABEL_TAIL");
    expect(json).not.toContain("UPDATED_TAIL");
    const data = evidence.data as {
      count: number;
      projects: Array<{ title: string; updatedAt: string; progress: { label: string } }>;
    };
    expect(data.count).toBe(1);
    expect(data.projects[0]!.title.length).toBeLessThan(hugeTitle.length);
    expect(data.projects[0]!.progress.label.length).toBeLessThan(hugeLabel.length);
    expect(data.projects[0]!.updatedAt.length).toBeLessThan(hugeUpdatedAt.length);
    expect(spy.listProjects).toBe(1);
  });

  it("returns at most 20 projects out of a large catalog within the JSON budget", async () => {
    const many = Array.from({ length: 300 }, (_, index) =>
      makeProject(`prj-${String(index + 1).padStart(3, "0")}`, `项目 ${index + 1}`));
    const { broker, spy, request } = setup({ projects: many });
    const result = await broker.invokeForCompanion(request({ arguments: { limit: 20 } }));
    expect(result.status).toBe("success");
    const data = result.evidence!.data as { count: number; totalProjects: number; projects: unknown[] };
    expect(data.count).toBe(20);
    expect(data.totalProjects).toBe(300);
    expect(data.projects).toHaveLength(20);
    expect(JSON.stringify(data).length).toBeLessThanOrEqual(
      CARRIER_BRIDGE_LIMITS.projectSummaryMaxResultChars,
    );
    expect(spy.listProjects).toBe(1);
  });

  it("clips an oversized health edition and keeps system.health within its budget", async () => {
    const edition = `ED_${"E".repeat(5000)}_EDITION_TAIL`;
    const { broker, request } = setup({ health: { status: "ok", healthy: true, edition } });
    const result = await broker.invokeForCompanion(healthRequest(request, { arguments: {} }));
    expect(result.status).toBe("success");
    const evidence = result.evidence!;
    expect(evidence.truncated).toBe(true);
    expect(JSON.stringify(evidence.data).length).toBeLessThanOrEqual(
      CARRIER_BRIDGE_LIMITS.systemHealthMaxResultChars,
    );
    expect(evidence.summary.length).toBeLessThanOrEqual(CARRIER_BRIDGE_LIMITS.summaryChars);
    expect(JSON.stringify(result)).not.toContain("EDITION_TAIL");
    expect(Object.keys(evidence.data as object).sort()).toEqual(["edition", "healthy", "status"]);
  });

  it("redacts port failures and malformed port data to a fixed EXECUTION_FAILED error without retry", async () => {
    const leak = "TOP_SECRET_PATH C:\\Users\\owner\\AppData\\sf\\memory.sqlite sk-live-123";
    const { broker, spy, request, state } = setup();

    state.listThrows = new Error(leak);
    const thrown = await broker.invokeForCompanion(request());
    expect(thrown.status).toBe("error");
    expect(thrown.code).toBe("EXECUTION_FAILED");
    expect(thrown.evidence).toBeUndefined();
    expect(thrown.error).toEqual({
      code: "EXECUTION_FAILED",
      message: "Tool execution failed; details were redacted.",
    });
    const thrownJson = JSON.stringify(thrown);
    expect(thrownJson).not.toContain("TOP_SECRET_PATH");
    expect(thrownJson).not.toContain("memory.sqlite");
    expect(thrownJson).not.toContain("sk-live-123");
    expect(spy.listProjects).toBe(1);
    expect(broker.listAudit().at(-1)).toMatchObject({
      decision: "error",
      code: "EXECUTION_FAILED",
      actor: { brokerBotId: CARRIER_BOT },
    });
    expect(JSON.stringify(broker.listAudit())).not.toContain("TOP_SECRET_PATH");

    state.listThrows = undefined;
    state.listResult = { ok: false, code: "PROJECT_LIST_FAILED", message: `LEAK ${leak}` };
    const failed = await broker.invokeForCompanion(request());
    expect(failed.status).toBe("error");
    expect(failed.code).toBe("EXECUTION_FAILED");
    expect(JSON.stringify(failed)).not.toContain("LEAK");
    expect(spy.listProjects).toBe(2);

    state.listResult = undefined;
    state.projects = [{
      projectId: "prj-001",
      title: 42,
      status: "active",
      progress: makeProgress(),
      updatedAt: "x",
      secret: leak,
    }];
    const malformed = await broker.invokeForCompanion(request());
    expect(malformed.status).toBe("error");
    expect(malformed.code).toBe("EXECUTION_FAILED");
    expect(JSON.stringify(malformed)).not.toContain(leak);
    expect(spy.listProjects).toBe(3);

    state.healthThrows = new Error(leak);
    const badHealth = await broker.invokeForCompanion(healthRequest(request, { arguments: {} }));
    expect(badHealth.status).toBe("error");
    expect(badHealth.code).toBe("EXECUTION_FAILED");
    expect(JSON.stringify(badHealth)).not.toContain("TOP_SECRET_PATH");
    expect(spy.getHealth).toBe(1);

    const audit = broker.listAudit();
    expect(audit).toHaveLength(4);
    expect(audit.every((event) => event.decision === "error" && event.code === "EXECUTION_FAILED")).toBe(true);
  });

  it("keeps audit events redacted and deeply frozen with no token, raw args, purpose, titles or output", async () => {
    const { broker, spy, request } = setup();
    const purpose = "PURPOSE_SECRET_SENTINEL_请勿入审计";
    const req = request({ arguments: { projectId: "prj-002" }, purpose });
    const call = broker.issueToken(req);
    const token = call.oneTimeToken;
    expect(typeof token).toBe("string");
    expect(token.length).toBeGreaterThan(16);
    const result = await broker.invokeIssuedCall(call);
    expect(result.status).toBe("success");

    const resultJson = JSON.stringify(result);
    expect(resultJson).not.toContain(token);
    expect(resultJson).not.toMatch(/oneTimeToken|grantId|grantVersion/);
    expect(resultJson).not.toContain(purpose);

    const audit = broker.listAudit();
    expect(audit).toHaveLength(1);
    const auditJson = JSON.stringify(audit);
    expect(auditJson).not.toContain(token);
    expect(auditJson).not.toContain(purpose);
    expect(auditJson).not.toContain("prj-002");
    expect(auditJson).not.toContain("贝塔项目");
    expect(auditJson).not.toContain("2/4");
    expect(auditJson).not.toContain('"arguments"');
    expect(auditJson).not.toContain('"summary"');

    const event = audit[0]!;
    expect(Object.keys(event).sort()).toEqual([
      "actor",
      "argumentsDigest",
      "at",
      "auditId",
      "code",
      "decision",
      "grantId",
      "grantVersion",
      "scope",
      "tool",
      "toolKind",
    ]);
    expect(Object.keys(event.actor).sort()).toEqual(["brokerBotId", "onBehalfOf"]);
    expect(Object.keys(event.actor.onBehalfOf).sort()).toEqual([
      "companionId",
      "conversationId",
      "ownerId",
      "requestId",
      "turnId",
    ]);
    expect(event.argumentsDigest).toBe(sha256Json({ projectId: "prj-002" }));
    expect(Object.isFrozen(audit)).toBe(true);
    expect(Object.isFrozen(event)).toBe(true);
    expect(Object.isFrozen(event.actor)).toBe(true);
    expect(Object.isFrozen(event.actor.onBehalfOf)).toBe(true);
    expect(Object.isFrozen(event.scope)).toBe(true);
    expect(audit).not.toBe(broker.listAudit());

    const before = auditJson;
    expect(() => {
      (event as unknown as { decision: string }).decision = "success";
    }).toThrow(TypeError);
    expect(() => {
      (audit as unknown as unknown[]).push({});
    }).toThrow(TypeError);
    expect(JSON.stringify(broker.listAudit())).toBe(before);
    expect(spy.listProjects).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Production adapter + real engine temp database
// ---------------------------------------------------------------------------

describe("createEngineCarrierReadPort (production adapter)", () => {
  it("projects only public fields from real-engine-shaped rows and never forwards free-text errors", () => {
    const rawProgress = {
      state: "in_progress",
      label: "1/2",
      fraction: 0.5,
      totalLeaves: 2,
      doneLeaves: 1,
      activeLeaves: 1,
      blockedLeaves: 0,
    };
    const rawProject = {
      projectId: "prj-real-1",
      key: "real-1",
      name: "真实项目",
      type: "ops",
      contentKind: null,
      status: "active",
      rootPath: "C:\\secret-root\\project",
      roots: [{ rootId: "r1", path: "C:\\secret-root\\project" }],
      defaultBotId: "bot-secret",
      defaultBotName: "secret bot",
      leaderQuestionIntercept: true,
      streamCount: 2,
      activeSessionCount: 1,
      docCount: 3,
      keyResultCount: 4,
      openHumanQuestions: 0,
      progress: rawProgress,
      updatedAt: "2026-12-20T09:00:00.000Z",
    };
    const rawHealth = {
      ok: true,
      edition: "v3.2.0-test",
      dataDir: "C:\\secret-data-dir",
      checkedAt: "2026-12-20T09:00:00.000Z",
      databases: {
        control: { ok: true, detail: "C:\\secret\\control.sqlite" },
        memory: { ok: true, detail: "memory" },
        corpus: { ok: true, detail: "corpus" },
      },
    };
    const fakeEngine = {
      listProjects: () => ({ ok: true as const, data: [rawProject], effects: [] }),
      getHealth: () => ({ ok: true as const, data: rawHealth, effects: [] }),
    };
    type EngineSurface = Parameters<typeof createEngineCarrierReadPort>[0];
    const port = createEngineCarrierReadPort(fakeEngine as unknown as EngineSurface);

    const projects = port.listProjects();
    expect(projects.ok).toBe(true);
    if (!projects.ok) throw new Error("unreachable");
    expect(projects.data).toEqual([{
      projectId: "prj-real-1",
      title: "真实项目",
      status: "active",
      progress: rawProgress,
      updatedAt: "2026-12-20T09:00:00.000Z",
    }]);
    const projectsJson = JSON.stringify(projects);
    for (const banned of ["rootPath", "roots", "defaultBot", "secret-root", "C:\\\\secret"]) {
      expect(projectsJson, banned).not.toContain(banned);
    }

    const health = port.getHealth();
    expect(health).toEqual({ ok: true, data: { status: "ok", healthy: true, edition: "v3.2.0-test" } });
    const healthJson = JSON.stringify(health);
    for (const banned of ["dataDir", "databases", "checkedAt", "secret-data-dir", "control.sqlite"]) {
      expect(healthJson, banned).not.toContain(banned);
    }

    const failing = {
      listProjects: () => ({
        ok: false as const,
        code: "PROJECT_LIST_FAILED",
        message: "SECRET C:\\secret\\db.sqlite",
        effects: [],
      }),
      getHealth: () => ({
        ok: false as const,
        code: "HEALTH_FAILED",
        message: "SECRET",
        effects: [],
      }),
    };
    const failingPort = createEngineCarrierReadPort(failing as unknown as EngineSurface);
    expect(failingPort.listProjects()).toEqual({ ok: false, code: "PROJECT_LIST_FAILED" });
    expect(failingPort.getHealth()).toEqual({ ok: false, code: "HEALTH_FAILED" });
  });
});

describe("real SuperfishEngine temp-database adapter", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) {
      try {
        cleanups.pop()!();
      } catch {
        /* best effort */
      }
    }
  });

  function openTempEngine(): { dir: string; storage: SqliteStorage; engine: SuperfishEngine } {
    const dir = mkdtempSync(join(tmpdir(), "sf-carrier-bridge-"));
    const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
    cleanups.push(() => storage.close());
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return { dir, storage, engine: new SuperfishEngine(storage) };
  }

  function memoryTableCounts(storage: SqliteStorage): Record<string, number> {
    const rows = storage.memoryDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: unknown }>;
    const counts: Record<string, number> = {};
    for (const row of rows) {
      const name = String(row.name);
      const countRow = storage.memoryDb
        .prepare(`SELECT COUNT(*) AS n FROM "${name.replace(/"/g, '""')}"`)
        .get() as { n?: unknown } | undefined;
      counts[name] = Number(countRow?.n ?? 0);
    }
    return counts;
  }

  it("reads real projects and health without leaking paths or changing memory/control state", async () => {
    const { dir, storage, engine } = openTempEngine();
    const secretRoot = join(dir, "private-owner-workspace-SECRET");
    const createdA = engine.createProject({ name: "真实引擎项目甲", type: "ops", rootPath: secretRoot }, "owner-1");
    const createdB = engine.createProject(
      { name: "真实引擎项目乙", type: "code", rootPath: join(dir, "second-secret-root") },
      "owner-1",
    );
    expect(createdA.ok).toBe(true);
    expect(createdB.ok).toBe(true);
    if (!createdA.ok || !createdB.ok) throw new Error("project creation failed");
    const realIds = [createdA.data.projectId, createdB.data.projectId];

    const port = createEngineCarrierReadPort(engine);
    const broker = createCarrierBroker({ port, brokerBotId: CARRIER_BOT, now: () => BASE_NOW });
    broker.registerGrant(makeGrant());
    const request = makeRequester();

    const generationsBefore = storage.getGenerations();
    const memoryBefore = memoryTableCounts(storage);
    const overviewBefore = storage.getOverviewCounts().counts;

    const summaryResult = await broker.invokeForCompanion(request({ arguments: { limit: 5 } }));
    expect(summaryResult.status).toBe("success");
    const evidence = summaryResult.evidence!;
    expect(realIds).toContain(evidence.sourceRef);
    const data = evidence.data as {
      count: number;
      totalProjects: number;
      projects: Array<{ projectId: string; title: string; status: string }>;
    };
    expect(data.count).toBe(2);
    expect(data.totalProjects).toBe(2);
    expect(data.projects.map((project) => project.projectId).sort()).toEqual([...realIds].sort());
    expect(data.projects.map((project) => project.title).sort()).toEqual(["真实引擎项目甲", "真实引擎项目乙"].sort());
    expect(data.projects.every((project) => project.status === "active")).toBe(true);

    const summaryJson = JSON.stringify(summaryResult);
    expect(summaryJson).not.toContain("rootPath");
    expect(summaryJson).not.toContain("dataDir");
    expect(summaryJson).not.toContain(dir);
    expect(summaryJson).not.toContain("private-owner-workspace-SECRET");
    expect(summaryJson).not.toContain("second-secret-root");

    const filtered = await broker.invokeForCompanion(request({ arguments: { projectId: realIds[0] } }));
    expect(filtered.status).toBe("success");
    expect(filtered.evidence!.sourceRef).toBe(realIds[0]);
    expect(filtered.evidence!.data).toMatchObject({ count: 1, totalProjects: 2 });

    const healthResult = await broker.invokeForCompanion(
      healthRequest(request, { arguments: {} }),
    );
    expect(healthResult.status).toBe("success");
    expect(healthResult.evidence!.sourceRef).toBe(CARRIER_SOURCE_SYSTEM_HEALTH);
    const healthData = healthResult.evidence!.data as { status: string; healthy: boolean; edition: string };
    expect(Object.keys(healthData).sort()).toEqual(["edition", "healthy", "status"]);
    expect(healthData.healthy).toBe(true);
    expect(healthData.status).toBe("ok");
    expect(typeof healthData.edition).toBe("string");
    expect(healthData.edition.length).toBeGreaterThan(0);
    const healthJson = JSON.stringify(healthResult);
    expect(healthJson).not.toContain(dir);
    expect(healthJson).not.toContain("dataDir");
    expect(healthJson).not.toContain("databases");

    expect(storage.getGenerations()).toEqual(generationsBefore);
    expect(memoryTableCounts(storage)).toEqual(memoryBefore);
    expect(storage.getOverviewCounts().counts).toEqual(overviewBefore);
  });
});
