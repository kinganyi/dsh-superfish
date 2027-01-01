import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { createBotSkillFilter } from "../src/app/bot-skill-filter.ts";
import { effectiveSignal, isAbortSignalLike } from "../src/app/companion-generation.ts";
import { errResult, okResult } from "../src/domain/types.ts";
import { tryHandleGovernanceRoute } from "../src/host/governance-routes.ts";
import { ROOM_MESSAGE_ATTACHMENT_MAX_BODY_BYTES } from "../src/host/room-attachment-validation.ts";
import { createRouteContext, panelAttribution, type PanelRouteDeps } from "../src/host/route-helpers.ts";
import { isPlainRecord, openRequestAbortScope, parsePageInteger } from "../src/host/routes/companion-request.ts";
import { tryHandleCompanionSelfSuggestionRoutes } from "../src/host/routes/companion-self-suggestion-routes.ts";
import { tryHandleCompanionSessionOpenRoutes } from "../src/host/routes/companion-session-open-routes.ts";
import { tryHandleCompanionSummaryCandidateRoutes } from "../src/host/routes/companion-summary-candidate-routes.ts";
import { tryHandleCompanionThreadSummaryRoutes } from "../src/host/routes/companion-thread-summary-routes.ts";
import { tryHandleCorpusStorageRoutes } from "../src/host/routes/corpus-storage-routes.ts";
import { tryHandleProjectsRoutes } from "../src/host/routes/projects-routes.ts";
import { tryHandleSettingsExecutorsRoutes } from "../src/host/routes/settings-executors-routes.ts";
import { asRecord, firstString } from "../src/host/routes/storage-input.ts";

const effects = [{ kind: "refresh_panel", scope: "settings" }] as const;

function exchange(subpath: string, deps: object, method = "POST", isOwner = true) {
  const req = Object.assign(new EventEmitter(), { pause: vi.fn() });
  const res = Object.assign(new EventEmitter(), {
    writeHead: vi.fn(), end: vi.fn(), destroyed: false, writableEnded: false,
  });
  const ctx = createRouteContext({
    req: req as unknown as IncomingMessage, res: res as unknown as ServerResponse,
    method, subpath, seg: subpath.split("/").filter(Boolean), sp: new URLSearchParams(),
    peer: { principal: { kind: isOwner ? "owner" : "viewer" } }, isOwner,
    startedMs: Date.now(), deps: deps as PanelRouteDeps,
  });
  function reply(status: number) {
    expect(res.writeHead).toHaveBeenCalledExactlyOnceWith(status, expect.any(Object));
    expect(res.end).toHaveBeenCalledTimes(1);
    return JSON.parse(res.end.mock.calls[0]![0]);
  }
  return { ctx, req, res, reply };
}

const writes = [
  ["/corpus/sessions/dsh/s1", "DELETE", tryHandleCorpusStorageRoutes, "deleteSessionWithTombstone"],
  ["/storage/vault/missing/doc/restore", "POST", tryHandleCorpusStorageRoutes, "restoreMissingVaultDoc"],
  ["/storage/vault/missing/doc/confirm-delete", "POST", tryHandleCorpusStorageRoutes, "confirmDeleteMissingVaultDoc"],
  ["/backup/run", "POST", tryHandleSettingsExecutorsRoutes, "runBackup"],
  ["/flagship/apply-preset", "POST", tryHandleSettingsExecutorsRoutes, "applyFlagshipPreset"],
] as const;

function writeDeps() {
  const success = okResult({}, effects);
  const engine = {
    restoreMissingVaultDoc: vi.fn().mockReturnValue(success),
    confirmDeleteMissingVaultDoc: vi.fn().mockReturnValue(success),
    runBackup: vi.fn().mockResolvedValue(success),
    applyFlagshipPreset: vi.fn().mockReturnValue(success),
  };
  const corpusIngestClient = { deleteSessionWithTombstone: vi.fn().mockResolvedValue({}) };
  const outbox = { flush: vi.fn() };
  return { engine, corpusIngestClient, outbox };
}

describe.each(writes)("owner write %s", (path, method, handle, action) => {
  it.each([
    ["malformed", 400, "INVALID_JSON"],
    ["array", 400, "INVALID_JSON"],
    ["read error", 400, "BODY_READ_ERROR"],
    ["over 1 MiB", 413, "BODY_TOO_LARGE"],
  ] as const)("rejects %s once without side effects", async (kind, status, code) => {
    const deps = writeDeps();
    const { ctx, req, reply } = exchange(path, deps, method);
    const pending = handle(ctx);
    // Drive readJsonBody's actual chunk, error and end listeners, including a late end.
    if (kind === "read error") {
      req.emit("data", "{");
      req.emit("error", new Error("stream interrupted"));
    } else if (kind === "over 1 MiB") {
      req.emit("data", Buffer.alloc(1024 * 1024 - 1, 32));
      req.emit("data", "{}");
    } else {
      req.emit("data", "[");
      req.emit("data", kind === "array" ? "]" : "}");
    }
    req.emit("end");
    expect(await pending).toBe(true);
    for (const spy of Object.values({ ...deps.engine, ...deps.corpusIngestClient, ...deps.outbox })) {
      expect(spy).not.toHaveBeenCalled();
    }
    expect(reply(status)).toMatchObject({ ok: false, error: { code } });
    expect(req.pause).toHaveBeenCalledTimes(status === 413 ? 1 : 0);
  });

  it.each([false, true])("preserves defaults and explicit arguments (body supplied %s)", async (explicit) => {
    const deps = writeDeps();
    const { ctx, req, reply } = exchange(path, deps, method);
    const pending = handle(ctx);
    if (explicit) req.emit("data", JSON.stringify({ actor: " panel ", reason: " test ", includeCorpus: false }));
    req.emit("end");
    expect(await pending).toBe(true);
    const actor = explicit ? "panel" : "owner";
    const attr = panelAttribution(true, actor);
    const args = {
      deleteSessionWithTombstone: ["dsh", "s1", explicit ? "test" : "owner_deleted", actor],
      restoreMissingVaultDoc: ["doc", actor, attr],
      confirmDeleteMissingVaultDoc: ["doc", explicit ? "test" : "user_confirmed_delete", actor, attr],
      runBackup: [actor, explicit ? { ...attr, includeCorpus: false } : attr],
      applyFlagshipPreset: [actor, attr],
    };
    expect({ ...deps.engine, ...deps.corpusIngestClient }[action]).toHaveBeenCalledExactlyOnceWith(...args[action]);
    expect(deps.outbox.flush).toHaveBeenCalledTimes(method === "DELETE" ? 0 : 1);
    expect(reply(action === "runBackup" ? 201 : 200).ok).toBe(true);
  });

  it("checks owner before dependencies and reading", async () => {
    const { ctx, req, reply } = exchange(path, {}, method, false);
    expect(await handle(ctx)).toBe(true);
    expect(req.eventNames()).toEqual([]);
    expect(reply(403).error.code).toBe("OWNER_REQUIRED");
  });
});

it("checks the corpus dependency before reading", async () => {
  const { ctx, req, reply } = exchange(writes[0][0], {}, "DELETE");
  expect(await tryHandleCorpusStorageRoutes(ctx)).toBe(true);
  expect(req.eventNames()).toEqual([]);
  expect(reply(503).error.code).toBe("CORPUS_INGEST_UNAVAILABLE");
});

it.each([
  ["SESSION_CONTROLLER_UNAVAILABLE", 503, 503], ["DISPATCHER_UNAVAILABLE", 503, 503],
  ["SESSION_ALREADY_BOUND", 409, 409], ["ROLE_SLOT_CONFLICT", 409, 409],
  ["BOT_NOT_FOUND", 404, 404], ["SESSION_NOT_FOUND", 404, 404],
  ["STREAM_NOT_FOUND", 404, 404], ["PROJECT_NOT_FOUND", 404, 404],
  ["SESSION_CREATE_FAILED", 502, 502], ["ROLE_ASSIGN_FAILED", 502, 502],
  ["MEMBERSHIP_NOT_FOUND", 404, 400], ["BIND_FAILED", 502, 400], ["UNKNOWN", 400, 400],
] as const)("maps %s in governance and project responses", async (code, governance, project) => {
  const fail = async () => ({ ok: false, code, message: "failed" });
  const deps = { steeringDispatcher: { provisionProjectRole: fail, provisionProject: fail } };
  for (const [path, handle, status] of [
    ["/projects/p/memberships", tryHandleGovernanceRoute, governance],
    ["/projects", tryHandleProjectsRoutes, project],
  ] as const) {
    const { ctx, req, reply } = exchange(path, deps);
    const pending = handle(ctx);
    req.emit("data", JSON.stringify({ role: "worker", defaultBotId: "bot" }));
    req.emit("end");
    expect(await pending).toBe(true);
    expect(reply(status).error).toEqual({ code, message: "failed" });
  }
});

it.each([
  ["POST", "memberships"], ["PATCH", "memberships/m/runtime-node"],
  ["POST", "memberships/m/spawn"], ["POST", "memberships/m/wake"],
  ["POST", "goal-proposals"], ["POST", "goal-proposals/g/approve"],
  ["POST", "goal-proposals/g/reject"], ["POST", "steering/post"],
])("governance %s %s replies once on a malformed body", async (method, path) => {
  const { ctx, req, reply } = exchange(`/projects/p/${path}`, { steeringDispatcher: {} }, method);
  const read = vi.spyOn(ctx, "readJsonBodyOrReply");
  const pending = tryHandleGovernanceRoute(ctx);
  req.emit("data", "{");
  req.emit("end");
  expect(await pending).toBe(true);
  expect(read.mock.calls).toEqual([path === "steering/post" ? [ROOM_MESSAGE_ATTACHMENT_MAX_BODY_BYTES] : []]);
  expect(reply(400).error.code).toBe("INVALID_JSON");
});

it.each(["approve", "reject"])("keeps the %s delegation reference", async (decision) => {
  const decide = vi.fn().mockReturnValue(okResult({}));
  const engine = { [`${decision}GoalProposal`]: decide };
  const { ctx, req, reply } = exchange(`/projects/p/goal-proposals/g/${decision}`, { engine });
  const pending = tryHandleGovernanceRoute(ctx);
  req.emit("end");
  expect(await pending).toBe(true);
  expect(decide.mock.calls[0]![0].attribution.delegationRef).toBe(`human_gate:project.goal.${decision}`);
  expect(reply(200).ok).toBe(true);
});

describe.each([
  ["/companion/self/suggestions/extract", tryHandleCompanionSelfSuggestionRoutes, "companionSelfSuggestionService", "extract"],
  ["/companion/thread-summary/candidates/extract", tryHandleCompanionSummaryCandidateRoutes, "companionSummaryCandidateService", "extract"],
  ["/companion/thread-summary/refresh", tryHandleCompanionThreadSummaryRoutes, "companionThreadSummaryService", "summarizeThread"],
] as const)("%s", (path, handle, dep, method) => {
  it.each(["success", "aborted", "close", "destroyed", "ended", "throw"])("cleans up both listeners on %s", async (mode) => {
    const run = vi.fn((_id: string, { signal }: { signal: AbortSignal }) => {
      if (mode === "aborted") req.emit("aborted");
      if (mode === "close") res.emit("close");
      if (mode === "throw") throw new Error("generation failed");
      return okResult({ cancelled: signal.aborted });
    });
    const { ctx, req, res, reply } = exchange(path, { [dep]: { [method]: run } });
    res.destroyed = mode === "destroyed";
    res.writableEnded = mode === "ended";
    const pending = handle(ctx);
    req.emit("data", JSON.stringify({ threadId: "t:1" }));
    req.emit("end");
    expect(await pending).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(req.listenerCount("aborted")).toBe(0);
    expect(res.listenerCount("close")).toBe(0);
    const cancelled = mode !== "success" && mode !== "throw";
    expect(run.mock.calls[0]![1].signal.aborted).toBe(cancelled);
    if (cancelled) expect(res.end).not.toHaveBeenCalled();
    else expect(reply(mode === "throw" ? 500 : 200).ok).toBe(mode === "success");
  });
});

it("ignores normal close and supports requests without event APIs", () => {
  const { ctx, res } = exchange("/", {});
  const scope = openRequestAbortScope(ctx.req, ctx.res);
  res.writableEnded = true;
  res.emit("close");
  expect(scope.signal.aborted).toBe(false);
  scope.cleanup();
  const bare = openRequestAbortScope({} as IncomingMessage, {} as ServerResponse);
  expect(bare.signal.aborted).toBe(false);
  bare.cleanup();
});

it("keeps strict Companion inputs and loose storage aliases distinct", () => {
  const inherited = Object.create({ alias: "fallback" });
  expect(isPlainRecord(inherited)).toBe(false);
  expect(isPlainRecord(Object.create(null))).toBe(true);
  expect(isPlainRecord([])).toBe(false);
  expect(asRecord(inherited)).toBe(inherited);
  expect(asRecord([])).toEqual({});
  expect(asRecord(null)).toEqual({});
  expect(firstString({ a: "", b: "alias" }, "a", "b")).toBe("");
  expect(firstString({ a: 42, b: " alias " }, "a", "b")).toBe(" alias ");
  expect(["0", "1", "9999999", "10000000", "01", "", " 1", "1.0", "-1"].map(parsePageInteger))
    .toEqual([0, 1, 9999999, null, null, null, null, null, null]);
});

it.each([400, 413])("session-open rejects a bad stream with %i without consuming a ticket", async (status) => {
  const reportResult = vi.fn();
  const { ctx, req, reply } = exchange("/companion/session-open/result", { sessionOpenTickets: { reportResult } });
  const pending = tryHandleCompanionSessionOpenRoutes(ctx);
  if (status === 400) req.emit("error", new Error("interrupted"));
  else req.emit("data", Buffer.alloc(2049));
  req.emit("end");
  expect(await pending).toBe(true);
  expect(reply(status).error.code).toBe(status === 400 ? "BODY_READ_ERROR" : "BODY_TOO_LARGE");
  expect(reportResult).not.toHaveBeenCalled();
});

describe("generation signals", () => {
  it("validates signal shapes and keeps a single signal by identity", () => {
    const signal = effectiveSignal(undefined, undefined);
    expect(signal.aborted).toBe(false);
    expect(isAbortSignalLike(signal)).toBe(true);
    expect(isAbortSignalLike({ aborted: false, addEventListener() {} })).toBe(false);
    expect(isAbortSignalLike(null)).toBe(false);
    expect(effectiveSignal(signal, signal)).toBe(signal);
    expect(effectiveSignal(signal, undefined)).toBe(signal);
    expect(effectiveSignal(undefined, signal)).toBe(signal);
  });

  it.each(["ambient", "call"] as const)("propagates %s cancellation before and after composition", (key) => {
    const controllers = { ambient: new AbortController(), call: new AbortController() };
    const combine = () => effectiveSignal(controllers.ambient.signal, controllers.call.signal);
    const signal = combine();
    expect(signal.aborted).toBe(false);
    controllers[key].abort();
    expect(signal.aborted).toBe(true);
    expect(combine().aborted).toBe(true);
  });

  it("without any(), chooses call unless ambient is already cancelled", () => {
    const ambient = new AbortController();
    const call = new AbortController();
    vi.stubGlobal("AbortSignal", {});
    try {
      const signal = effectiveSignal(ambient.signal, call.signal);
      expect(signal).toBe(call.signal);
      ambient.abort();
      expect(signal.aborted).toBe(false);
      expect(effectiveSignal(ambient.signal, call.signal)).toBe(ambient.signal);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("skill lookup", () => {
  const options = { scope: { session: { id: "sid" } } };
  function skillPort() {
    return {
      lookupSessionBotId: vi.fn((sid: string) => sid === "sid" ? "bound" : null),
      lookupFlagshipBotId: vi.fn((): string | null => "flag"),
      lookupBot: vi.fn((botId: string) => botId === "missing" ? null : {
        botId, name: botId, status: "active", kind: "agent", isFlagship: botId === "flag",
      }),
      listActiveMounts: vi.fn(() => []),
    };
  }

  it("fails closed on override exceptions without querying the session or flagship", async () => {
    const port = skillPort();
    const filter = createBotSkillFilter({ port, resolveSessionBotId: () => { throw new Error("offline"); } });
    expect(await filter.allowanceForOptions(options)).toMatchObject({
      botId: null, botName: null, resolution: "none", sessionMatched: false, allowedFunctionIds: [],
    });
    for (const spy of Object.values(port)) expect(spy).not.toHaveBeenCalled();
  });

  it("distinguishes an empty override from an unknown bot and a valid override", async () => {
    const port = skillPort();
    const filter = createBotSkillFilter({ port, resolveSessionBotId: async (opts) => String(opts) });
    expect(await filter.resolveEffectiveBot(" custom ")).toEqual({
      botId: "custom", botName: "custom", resolution: "session", sessionMatched: true,
    });
    expect(await filter.allowanceForOptions("missing")).toMatchObject({
      botId: "missing", botName: null, resolution: "session", sessionMatched: true, allowedSlugs: [],
    });
    expect(port.lookupFlagshipBotId).not.toHaveBeenCalled();
    expect(await filter.resolveEffectiveBot(" ")).toMatchObject({ botId: "flag", resolution: "flagship_fallback" });
    expect(port.lookupSessionBotId).not.toHaveBeenCalled();
  });

  it("preserves synchronous session allowances and no-flagship fallback", async () => {
    const port = skillPort();
    const filter = createBotSkillFilter({ port });
    expect(filter.allowanceForSession("sid")).toMatchObject({ botId: "bound", sessionMatched: true });
    expect(await filter.resolveEffectiveBot(options)).toMatchObject({ botId: "bound", resolution: "session" });
    expect(filter.allowanceForSession(null)).toMatchObject({ botId: "flag", resolution: "flagship_fallback" });
    port.lookupFlagshipBotId.mockReturnValue(null);
    expect(await filter.resolveEffectiveBot({})).toEqual({ botId: null, botName: null, resolution: "none", sessionMatched: false });
  });
});

describe("domain responses", () => {
  it.each([
    ["OTHER_NOT_FOUND", 404], ["ARTIFACT_ROOT_NOT_FOUND", 404], ["OWNER_REQUIRED", 403],
    ["POLICY_DENIED", 403], ["DECIDER_IN_USE", 409], ["VAULT_CONFLICT", 409],
    ["KR_VERSION_CONFLICT", 409], ["REMINDER_STALE", 409], ["URGE_LIMIT", 429],
    ["URGE_COOLDOWN", 429], ["ARTIFACT_ROOT_NOT_DIRECTORY", 422], ["UNKNOWN", 400],
  ] as const)("maps %s without flushing", async (code, status) => {
    const flush = vi.fn();
    const { ctx, reply } = exchange("/", { outbox: { flush } });
    await ctx.respondDomain({ ...errResult(code, "failure"), effects });
    expect(reply(status).error).toEqual({ code, message: "failure" });
    expect(flush).not.toHaveBeenCalled();
  });

  it.each([undefined, 201])("waits for flush before writing success (%s)", async (status) => {
    const gate = Promise.withResolvers<void>();
    const flush = vi.fn(() => gate.promise);
    const { ctx, res, reply } = exchange("/", { outbox: { flush } });
    const pending = ctx.respondDomain(okResult("ok", effects), status);
    expect(flush).toHaveBeenCalledExactlyOnceWith(effects);
    expect(res.writeHead).not.toHaveBeenCalled();
    gate.resolve();
    await pending;
    expect(reply(status ?? 200).data).toBe("ok");
  });

  it("propagates a rejected flush without writing a response", async () => {
    const flush = vi.fn().mockRejectedValue(new Error("flush failed"));
    const { ctx, res } = exchange("/", { outbox: { flush } });
    await expect(ctx.respondDomain(okResult({}, effects))).rejects.toThrow("flush failed");
    expect(res.writeHead).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
  });
});
