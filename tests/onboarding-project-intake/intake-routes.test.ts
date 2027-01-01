import { afterEach, describe, expect, it } from "vitest";
import { handleOnboardingPhase1ProjectRoutes } from "../../src/host/routes/onboarding-phase1-project.ts";
import { createIntakeFixture, type IntakeFixture } from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture(): IntakeFixture {
  const f = createIntakeFixture();
  cleanups.push(() => f.cleanup());
  return f;
}

interface CallOptions {
  readonly method?: string;
  readonly subpath: string;
  readonly body?: Record<string, unknown> | null;
  readonly owner?: boolean;
}

function makeCall(f: IntakeFixture, options: CallOptions) {
  const replies: Array<{ status: number; ok: boolean; data: unknown; error: unknown }> = [];
  const owner = options.owner !== false;
  const systemPrompt = (f.hostContext as { systemPrompt?: unknown }).systemPrompt;
  const ctx: Record<string, unknown> = {
    workspaceRegistry: f.host.workspaceRegistry,
    sessionController: f.host.sessionController,
    sessionPersistence: f.host.sessionPersistence,
    sessionQuery: null,
    llm: f.host.llm,
    agentDefaultModel: f.host.agentDefaultModel,
    systemPrompt,
    get(name: string) { return ctx[name] ?? null; },
  };
  const rctx = {
    method: options.method ?? "POST",
    subpath: options.subpath,
    seg: options.subpath.split("/").filter(Boolean),
    sp: new URLSearchParams(),
    isOwner: owner,
    deps: {
      engine: f.intakeEngine,
      controlDb: f.storage.controlDb,
      dataDir: f.dir,
      library: f.library,
      ctx,
    },
    outbox: { flush: async () => undefined },
    panelAttribution: () => f.attribution,
    requireOwner: () => {
      if (!owner) {
        replies.push({ status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED", message: "仅限本人操作" } });
        return false;
      }
      return true;
    },
    readJsonBodyOrReply: async () => options.body === null ? null : { body: options.body ?? {}, rawText: "{}" },
    sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => replies.push({ status, ok, data, error }),
  } as never;
  return handleOnboardingPhase1ProjectRoutes(rctx).then((matched) => ({ matched, reply: replies[0], replies }));
}

describe("onboarding-phase1-project route handler", () => {
  it("ignores paths outside its prefix", async () => {
    const f = fixture();
    const out = await makeCall(f, { method: "GET", subpath: "/v3/onboarding/scan/progress" });
    expect(out.matched).toBe(false);
    expect(out.replies).toHaveLength(0);
  });

  it("requires owner before touching catalog or state", async () => {
    const f = fixture();
    const out = await makeCall(f, { method: "GET", subpath: "/onboarding-phase1-project/catalog", owner: false });
    expect(out.matched).toBe(true);
    expect(out.reply).toMatchObject({ status: 403, ok: false });
    expect(out.reply?.error).toMatchObject({ code: "OWNER_REQUIRED" });
    expect(f.registryCreateCalls).toHaveLength(0);
    expect(f.streamCalls.count).toBe(0);
  });

  it("serves the read-only catalog and rejects unsupported methods", async () => {
    const f = fixture();
    const cat = await makeCall(f, { method: "GET", subpath: "/onboarding-phase1-project/catalog" });
    expect(cat.matched).toBe(true);
    expect(cat.reply).toMatchObject({ status: 200, ok: true });
    expect((cat.reply?.data as { workspaces: unknown[] }).workspaces).toHaveLength(2);
    expect(f.registryCreateCalls).toHaveLength(0);
    expect(f.createCalls).toHaveLength(0);
    expect(f.streamCalls.count).toBe(0);

    const wrong = await makeCall(f, { method: "GET", subpath: "/onboarding-phase1-project/commit" });
    expect(wrong.matched).toBe(true);
    expect(wrong.reply).toMatchObject({ status: 405, ok: false });
    const unknown = await makeCall(f, { method: "POST", subpath: "/onboarding-phase1-project/unknown" });
    expect(unknown.reply).toMatchObject({ status: 404, ok: false });
  });

  it("runs analyze then commit through the real route and maps domain errors to envelopes", async () => {
    const f = fixture();
    const analyzed = await makeCall(f, {
      method: "POST",
      subpath: "/onboarding-phase1-project/analyze",
      body: { clientRequestId: "route-req-1", workspaceIds: ["ws-a"], sessionIds: [] },
    });
    expect(analyzed.reply).toMatchObject({ status: 200, ok: true });
    const analysis = analyzed.reply?.data as { draft: { sessions: Array<{ hostSessionId: string; botId: string }> } };
    expect(analysis.draft.sessions.map((s) => s.hostSessionId)).toEqual(["host-s1", "host-s2"]);

    const committed = await makeCall(f, {
      method: "POST",
      subpath: "/onboarding-phase1-project/commit",
      body: {
        clientRequestId: "route-req-1",
        draft: {
          name: "路由创建的项目",
          goalText: "验证正式创建",
          selectedSessionIds: ["host-s1"],
          sessionBots: { "host-s1": "bot-flagship" },
        },
      },
    });
    expect(committed.reply).toMatchObject({ status: 200, ok: true });
    const result = committed.reply?.data as { status: string; project: { key: string }; sessionCount: number };
    expect(result.status).toBe("completed");
    expect(result.project.key).toBeTruthy();
    expect(result.sessionCount).toBe(1);
    expect(f.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_projects WHERE key=?").get(result.project.key)?.n).toBe(1);

    const invalid = await makeCall(f, {
      method: "POST",
      subpath: "/onboarding-phase1-project/commit",
      body: { clientRequestId: "route-req-missing" },
    });
    expect(invalid.reply).toMatchObject({ status: 409, ok: false });
    expect(invalid.reply?.error).toMatchObject({ code: "ANALYSIS_REQUIRED" });

    const badSelection = await makeCall(f, {
      method: "POST",
      subpath: "/onboarding-phase1-project/analyze",
      body: { clientRequestId: "route-req-empty", workspaceIds: [], sessionIds: [] },
    });
    expect(badSelection.reply).toMatchObject({ status: 400, ok: false });
    expect(badSelection.reply?.error).toMatchObject({ code: "NO_SESSION_SELECTED" });
  });
});
