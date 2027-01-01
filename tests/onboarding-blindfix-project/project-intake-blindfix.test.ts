/**
 * Blind-review R1 project-intake regressions (P1-1 / P1-3 / P2-4 / P2-6 / P2-3 backend).
 * Fixtures use the real DSH 0.4.1 shapes: SessionPersistenceSnapshot `{header:{id}, revision, eventCount}`,
 * SessionRecord `{header, live, persisted}`, `SessionHandle.read(offset,length) -> {eventState, events}`,
 * and a disposable SessionObservation lease.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createIntakeFixture, type IntakeFixture } from "../onboarding-project-intake/fixture.ts";
import { onboardingProjectKey } from "../../src/app/onboarding/project-intake/intake-service.ts";
import { observeHostSessionText, type HostServices } from "../../src/app/onboarding/project-intake/host-bridge.ts";
import { sha256Hex } from "../../src/domain/hashing.ts";
import { handleOnboardingPhase1ProjectRoutes } from "../../src/host/routes/onboarding-phase1-project.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture(options?: Parameters<typeof createIntakeFixture>[0]): IntakeFixture {
  const f = createIntakeFixture(options);
  cleanups.push(() => f.cleanup());
  return f;
}

function projectCount(f: IntakeFixture): number {
  return Number(f.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_projects").get()?.n ?? 0);
}

const DRAFT_A = {
  name: "可重试项目",
  goalText: "完成第 3 集全流程交付",
  selectedSessionIds: ["host-s1", "host-s2"],
  sessionBots: { "host-s1": "bot-flagship", "host-s2": "bot-pm" },
} as const;

function requestRecord(f: IntakeFixture, clientRequestId: string): Record<string, unknown> | null {
  const key = `onboarding_project_intake_req_${sha256Hex(clientRequestId).slice(0, 24)}`;
  const result = f.engine.getSetting(key);
  return result?.ok && result.data && typeof result.data === "object"
    ? result.data as Record<string, unknown>
    : null;
}

function dismissSymbol(): symbol {
  return (Symbol as unknown as { readonly dispose?: symbol }).dispose ?? Symbol.for("Symbol.dispose");
}

function asyncDisposeSymbol(): symbol {
  return (Symbol as unknown as { readonly asyncDispose?: symbol }).asyncDispose ?? Symbol.for("Symbol.asyncDispose");
}

describe("P1-1 real DSH 0.4.1 session list and handle.read shapes", () => {
  it("catalog + analyze work from header.id/eventCount snapshots and handle.read (no top-level id)", async () => {
    const f = fixture();
    // The fixture itself returns real DSH shapes: prove no top-level id/persistedEventCount or readEvents shim.
    const snapshots = await f.host.sessionPersistence!.list!();
    expect(snapshots.length).toBeGreaterThanOrEqual(3);
    const first = snapshots.find((s) => s.header?.id === "host-s1")!;
    expect("id" in first).toBe(false);
    expect("persistedEventCount" in first).toBe(false);
    expect(first.eventCount).toBe(2);
    const queryRecords = await f.host.sessionQuery!.listSessions!();
    expect("id" in queryRecords[0]!).toBe(false);
    expect(queryRecords[0]!.header?.id).toBe("host-s1");

    const cat = await f.service.catalog();
    expect(cat.sessions.map((s) => s.hostSessionId)).toEqual(["host-s1", "host-s2", "host-s3"]);
    expect(cat.sessions.map((s) => s.title)).toEqual(["第 3 集脚本讨论", "海报评审", "运营复盘"]);
    expect(cat.sessions.map((s) => s.eventCount)).toEqual([2, 2, 2]);
    expect(cat.sessions.every((s) => s.updatedAt !== null)).toBe(true);
    expect(cat.sessions.find((s) => s.hostSessionId === "host-s1")?.workspaceId).toBe("ws-a");
    expect(cat.sessions.some((s) => s.hostSessionId === "host-sub" || s.hostSessionId === "host-arch")).toBe(false);
    // Catalog is read-only: no handles opened, no lease observed, no model call.
    expect(f.counters.handleCloseCalls).toBe(0);
    expect(f.counters.observeCalls).toBe(0);

    const analysis = await f.service.analyze({ clientRequestId: "req-real-shape", workspaceIds: ["ws-a"], sessionIds: [] });
    expect(analysis.draft.sessions.map((s) => s.hostSessionId)).toEqual(["host-s1", "host-s2"]);
    expect(analysis.draft.sessions.map((s) => s.title)).toEqual(["第 3 集脚本讨论", "海报评审"]);
    expect(f.openCalls.map((c) => c.id)).toEqual(["host-s1", "host-s2"]);
    expect(f.llmRequests[0]?.prompt).toContain("我们想完成第 3 集脚本和分镜");
    expect(f.llmRequests[0]?.prompt).toContain("海报初稿已确认");
    // Each opened handle closed exactly once via the real close(); lease path was never needed.
    expect(f.counters.handleCloseCalls).toBe(2);
    expect(f.counters.observeCalls).toBe(0);
  });

  it("keeps ordinary rewind children listed and filters subagent/side sessions by origin/depth", async () => {
    const f = fixture({ includeRewindAndSide: true });
    const cat = await f.service.catalog();
    const ids = cat.sessions.map((s) => s.hostSessionId);
    expect(ids).toContain("host-rewind");
    expect(ids).not.toContain("host-sub");
    expect(ids).not.toContain("host-side");
    expect(cat.sessions.find((s) => s.hostSessionId === "host-rewind")?.title).toBe("改写后的脚本讨论");

    const analysis = await f.service.analyze({ clientRequestId: "req-rewind", workspaceIds: ["ws-a"], sessionIds: [] });
    expect(analysis.draft.sessions.map((s) => s.hostSessionId)).toEqual(["host-s1", "host-s2", "host-rewind"]);
    expect(f.openCalls.map((c) => c.id)).toEqual(["host-s1", "host-s2", "host-rewind"]);
  });

  it("falls back to sessionQuery.listSessions when persistence.list returns an empty array, deduping by id", async () => {
    const f = fixture();
    (f.host.sessionPersistence as { list?: unknown }).list = async () => [];
    const cat = await f.service.catalog();
    expect(cat.sessions.map((s) => s.hostSessionId)).toEqual(["host-s1", "host-s2", "host-s3"]);
    expect(cat.sessions.map((s) => s.title)).toEqual(["第 3 集脚本讨论", "海报评审", "运营复盘"]);
    expect(f.counters.handleCloseCalls).toBe(0);
  });

  it("uses the sf_sessions ledger title when the host title projection has no title", async () => {
    const f = fixture();
    // Seed a real ledger row (host row with a synced title) and drop the host title projection for it.
    const rec = f.sessions.get("host-s3")!;
    rec.title = "";
    f.storage.controlDb.prepare(
      `INSERT INTO sf_sessions (session_uid, host, session_id, bot_id, title, status, opened_at)
       VALUES (?,?,?,?,?,?,?)`,
    ).run("sess-host-s3", "dsh", "host-s3", "bot-flagship", "台账里的运营复盘标题", "idle", "2026-12-30T10:00:00.000Z");
    const cat = await f.service.catalog();
    expect(cat.sessions.find((s) => s.hostSessionId === "host-s3")?.title).toBe("台账里的运营复盘标题");
    // Without a ledger title either, the fallback is readable and never a bare constant.
    const s1 = cat.sessions.find((s) => s.hostSessionId === "host-s1")!;
    expect(s1.title).toBeTruthy();
  });
});

describe("P2-6 SessionHandle close and observation lease disposal", () => {
  it("closes each real handle once and disposes the sessionQuery lease exactly once on success", async () => {
    const f = fixture({ queryOnly: true });
    const analysis = await f.service.analyze({ clientRequestId: "req-lease-ok", workspaceIds: [], sessionIds: ["host-s1"] });
    expect(analysis.draft.sessions.map((s) => s.hostSessionId)).toEqual(["host-s1"]);
    expect(f.llmRequests[0]?.prompt).toContain("我们想完成第 3 集脚本和分镜");
    expect(f.counters.observeCalls).toBe(1);
    expect(f.counters.dataReadEventsCalls).toBe(1);
    expect(f.counters.leaseDisposeCalls).toBe(1);
    expect(f.counters.leaseLegacyDisposeCalls).toBe(0);
  });

  it("still disposes the lease exactly once when reading observed events throws", async () => {
    const f = fixture({ queryOnly: true });
    f.failNextObserveRead();
    // Both sources fail honestly: the only selected session is dropped with a real warning.
    await expect(f.service.analyze({ clientRequestId: "req-lease-throw", workspaceIds: [], sessionIds: ["host-s1"] }))
      .rejects.toMatchObject({ code: "NO_READABLE_SESSION", status: 400 });
    expect(f.counters.observeCalls).toBe(1);
    expect(f.counters.dataReadEventsCalls).toBe(1);
    expect(f.counters.leaseDisposeCalls).toBe(1);
    // Read failed before any model call: no fabricated draft was produced.
    expect(f.llmRequests).toHaveLength(0);
  });

  it("supports an asyncDispose-only handle and a legacy dispose()-only lease, each called once", async () => {
    const events = [
      { seq: 0, type: "user/message", data: { message: { content: [{ type: "text", text: "来自兼容句柄的正文" }] } } },
    ];
    let closeCalls = 0;
    let asyncDisposeCalls = 0;
    let legacyDisposeCalls = 0;
    const handle: Record<PropertyKey, unknown> = {
      id: "s-compat",
      header: { id: "s-compat", createdAt: Date.UTC(2026, 11, 30) },
      inheritedEventCount: 0,
      access: "read",
      async read() { return { eventState: "shared", events }; },
    };
    handle[asyncDisposeSymbol()] = () => { asyncDisposeCalls += 1; };
    const lease: Record<PropertyKey, unknown> = {
      header: { id: "s-lease" },
      events,
      data: { async readEvents() { return events; } },
      dispose() { legacyDisposeCalls += 1; },
    };
    const host: HostServices = {
      workspaceRegistry: null,
      sessionController: null,
      sessionPersistence: {
        async open() { return handle as never; },
      },
      sessionQuery: {
        async observeSession() { return lease as never; },
      },
    };
    // Handle path only (persistence returns events): asyncDispose used once because close() is absent.
    const viaHandle = await observeHostSessionText(host, "s-compat");
    expect(viaHandle.text).toContain("来自兼容句柄的正文");
    expect(closeCalls).toBe(0);
    expect(asyncDisposeCalls).toBe(1);
    expect(legacyDisposeCalls).toBe(0);

    // Lease path only (persistence absent): legacy dispose() used once because [Symbol.dispose] is absent.
    const leaseOnly: HostServices = { ...host, sessionPersistence: null };
    const viaLease = await observeHostSessionText(leaseOnly, "s-lease");
    expect(viaLease.text).toContain("来自兼容句柄的正文");
    expect(legacyDisposeCalls).toBe(1);
    expect(closeCalls + asyncDisposeCalls).toBe(1);
    expect(typeof (lease as Record<PropertyKey, unknown>)[dismissSymbol()]).toBe("undefined");
  });
});

describe("P1-3 commit checkpoint atomicity and deterministic project key", () => {
  it("does not create a second project when the checkpoint save fails after the project committed", async () => {
    const f = fixture();
    await f.service.analyze({ clientRequestId: "req-idem-checkpoint", workspaceIds: ["ws-a"], sessionIds: [] });
    f.failNextCheckpointSave();
    await expect(f.service.commit({ clientRequestId: "req-idem-checkpoint", draft: DRAFT_A }))
      .rejects.toMatchObject({ code: "STATE_PERSIST_FAILED", status: 503 });
    expect(projectCount(f)).toBe(1);
    const afterFailure = requestRecord(f, "req-idem-checkpoint");
    expect(afterFailure?.status).toBe("creating");
    expect(afterFailure?.commit).toBeUndefined();
    expect(afterFailure?.intent).toMatchObject({ projectKey: onboardingProjectKey("req-idem-checkpoint") });

    // Retry through a fresh service instance (restart semantics) with the same clientRequestId.
    const retry = await f.newService().commit({ clientRequestId: "req-idem-checkpoint", draft: DRAFT_A });
    expect(retry.status).toBe("completed");
    expect(retry.sessionCount).toBe(2);
    expect(retry.project.key).toBe(onboardingProjectKey("req-idem-checkpoint"));
    expect(retry.project.key).toMatch(/^[a-z0-9][a-z0-9_-]{1,63}$/);
    expect(projectCount(f)).toBe(1);
    expect(afterFailure?.intent).toBeTruthy();
  });

  it("adopts the committed project when follow.createProject throws on its post-commit detail read", async () => {
    const f = fixture();
    await f.service.analyze({ clientRequestId: "req-idem-read", workspaceIds: ["ws-a"], sessionIds: [] });
    f.failNextReadDocContent();
    const result = await f.service.commit({ clientRequestId: "req-idem-read", draft: DRAFT_A });
    expect(result.status).toBe("completed");
    expect(result.sessionCount).toBe(2);
    expect(result.project.key).toBe(onboardingProjectKey("req-idem-read"));
    expect(projectCount(f)).toBe(1);
    // The project really committed with the intended goal (not a half-created shell).
    const goal = f.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_docs WHERE project_id = ?").get(result.project.id);
    expect(Number(goal?.n ?? 0)).toBeGreaterThanOrEqual(1);
  });

  it("adopts a project pre-committed under the deterministic key when no checkpoint was ever stored", async () => {
    const f = fixture();
    await f.service.analyze({ clientRequestId: "req-idem-crash", workspaceIds: ["ws-a"], sessionIds: [] });
    const key = onboardingProjectKey("req-idem-crash");
    const created = f.engine.createProject({ name: DRAFT_A.name, type: "mixed", key }, "owner", f.attribution);
    expect(created.ok).toBe(true);
    const seededId = created.ok ? created.data.projectId : "";
    expect(projectCount(f)).toBe(1);

    const result = await f.service.commit({ clientRequestId: "req-idem-crash", draft: DRAFT_A });
    expect(result.status).toBe("completed");
    expect(result.project.id).toBe(seededId);
    expect(result.project.key).toBe(key);
    expect(projectCount(f)).toBe(1);
  });
});

describe("P2-4 draft consistency on retry and confirmPmHandover whitelist", () => {
  it("rejects a different draft under an existing checkpoint with 409 and changes nothing", async () => {
    const f = fixture();
    await f.service.analyze({ clientRequestId: "req-draft-conflict", workspaceIds: ["ws-a"], sessionIds: [] });
    const first = await f.service.commit({ clientRequestId: "req-draft-conflict", draft: DRAFT_A });
    expect(first.status).toBe("completed");

    for (const changed of [
      { ...DRAFT_A, name: "换了个名字" },
      { ...DRAFT_A, goalText: "换了个目标" },
      { ...DRAFT_A, selectedSessionIds: ["host-s1"], sessionBots: { "host-s1": "bot-flagship" } },
      { ...DRAFT_A, sessionBots: { "host-s1": "bot-pm", "host-s2": "bot-flagship" } },
      { ...DRAFT_A, pmSessionHostId: "host-s1" },
    ]) {
      await expect(f.service.commit({ clientRequestId: "req-draft-conflict", draft: changed }))
        .rejects.toMatchObject({ code: "CLIENT_REQUEST_DRAFT_CONFLICT", status: 409 });
    }
    expect(projectCount(f)).toBe(1);
    // Identical normalized draft is accepted and returns the stored result.
    const repeat = await f.service.commit({ clientRequestId: "req-draft-conflict", draft: DRAFT_A });
    expect(repeat).toEqual(first);
  });

  it("accepts confirmPmHandover either at top level or inside body.draft as a one-way whitelist upgrade", async () => {
    const f = fixture();
    await f.service.analyze({ clientRequestId: "req-handover", workspaceIds: ["ws-a"], sessionIds: [] });
    f.failNextClaim();
    const pmDraft = {
      name: "交接确认项目",
      goalText: "验证项目经理交接确认",
      selectedSessionIds: ["host-s1"],
      sessionBots: { "host-s1": "bot-flagship" },
      pmSessionHostId: "host-s1",
      confirmPmHandover: false,
    };
    const partial = await f.service.commit({ clientRequestId: "req-handover", draft: pmDraft });
    expect(partial.status).toBe("partial");
    expect(partial.failedSessionCount).toBe(1);
    expect(requestRecord(f, "req-handover")?.commit).toMatchObject({ confirmPmHandover: false });

    const retry = await f.service.commit({
      clientRequestId: "req-handover",
      draft: { ...pmDraft, confirmPmHandover: true },
    });
    expect(retry.status).toBe("completed");
    expect(retry.sessionCount).toBe(1);
    expect(requestRecord(f, "req-handover")?.commit).toMatchObject({ confirmPmHandover: true });
    expect(projectCount(f)).toBe(1);
  });
});

describe("P2-3 GET /latest read-only persistence and route", () => {
  it("returns { latest: null } before anything is persisted and never touches model or sessions", async () => {
    const f = fixture();
    const before = { stream: f.streamCalls.count, open: f.openCalls.length, creates: f.createCalls.length };
    expect(f.service.latest()).toEqual({ latest: null });
    const after = { stream: f.streamCalls.count, open: f.openCalls.length, creates: f.createCalls.length };
    expect(after).toEqual(before);
  });

  it("persists the latest draft then completed result across service restarts", async () => {
    const f = fixture();
    await f.service.analyze({ clientRequestId: "req-latest-1", workspaceIds: ["ws-a"], sessionIds: [] });
    const draftLatest = f.service.latest();
    expect(draftLatest.latest).toMatchObject({
      clientRequestId: "req-latest-1",
      status: "draft",
      result: null,
      analysis: { draft: { name: "内容创作项目" } },
    });
    const reopened = f.newService().latest();
    expect(reopened).toEqual(draftLatest);

    const committed = await f.service.commit({ clientRequestId: "req-latest-1", draft: DRAFT_A });
    const doneLatest = f.newService().latest();
    expect(doneLatest.latest).toMatchObject({
      clientRequestId: "req-latest-1",
      status: "completed",
      analysis: { draft: { name: "内容创作项目" } },
      result: { status: "completed", project: { key: committed.project.key } },
    });
    // Latest read triggers zero model / session / project side effects.
    const countersBefore = {
      stream: f.streamCalls.count,
      open: f.openCalls.length,
      creates: f.createCalls.length,
      projects: projectCount(f),
    };
    f.newService().latest();
    expect({
      stream: f.streamCalls.count,
      open: f.openCalls.length,
      creates: f.createCalls.length,
      projects: projectCount(f),
    }).toEqual(countersBefore);
  });

  it("serves GET /latest through the route handler (owner-only, read-only) without side effects", async () => {
    const f = fixture();
    const call = async (subpath: string, options: { method?: string; owner?: boolean } = {}) => {
      const replies: Array<{ status: number; ok: boolean; data: unknown; error: unknown }> = [];
      const owner = options.owner !== false;
      const ctx: Record<string, unknown> = {
        workspaceRegistry: f.host.workspaceRegistry,
        sessionController: f.host.sessionController,
        sessionPersistence: f.host.sessionPersistence,
        sessionQuery: f.host.sessionQuery,
        llm: f.host.llm,
        agentDefaultModel: f.host.agentDefaultModel,
        get(name: string) { return ctx[name] ?? null; },
      };
      const rctx = {
        method: options.method ?? "GET",
        subpath,
        seg: subpath.split("/").filter(Boolean),
        sp: new URLSearchParams(),
        isOwner: owner,
        deps: { engine: f.intakeEngine, controlDb: f.storage.controlDb, dataDir: f.dir, library: f.library, ctx },
        outbox: { flush: async () => undefined },
        panelAttribution: () => f.attribution,
        requireOwner: () => {
          if (!owner) {
            replies.push({ status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED", message: "仅限本人操作" } });
            return false;
          }
          return true;
        },
        readJsonBodyOrReply: async () => null,
        sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => replies.push({ status, ok, data, error }),
      } as never;
      await handleOnboardingPhase1ProjectRoutes(rctx);
      return replies[0];
    };

    expect((await call("/onboarding-phase1-project/latest", { owner: false }))?.status).toBe(403);
    const empty = await call("/onboarding-phase1-project/latest");
    expect(empty).toMatchObject({ status: 200, ok: true, data: { latest: null }, error: null });

    await f.service.analyze({ clientRequestId: "req-latest-route", workspaceIds: ["ws-a"], sessionIds: [] });
    const draft = await call("/onboarding-phase1-project/latest");
    expect(draft?.status).toBe(200);
    expect((draft?.data as { latest: { status: string; clientRequestId: string } }).latest).toMatchObject({
      status: "draft",
      clientRequestId: "req-latest-route",
    });
    expect(f.streamCalls.count).toBe(1); // only the analyze model call; /latest added none
    expect(f.openCalls.length).toBe(2); // only analyze handle reads
  });
});

describe("P2 (N2) open failure still falls back to sessionQuery observation", () => {
  it("reads content through sessionQuery when sessionPersistence.open rejects, disposing the lease once", async () => {
    const f = fixture();
    const originalOpen = f.host.sessionPersistence!.open!;
    f.host.sessionPersistence!.open = async () => { throw new Error("SessionPersistenceNotFoundError"); };
    try {
      const analysis = await f.service.analyze({ clientRequestId: "req-open-reject", workspaceIds: ["ws-a"], sessionIds: [] });
      expect(analysis.draft.sessions.map((s) => s.hostSessionId)).toEqual(["host-s1", "host-s2"]);
      expect(f.llmRequests[0]?.prompt).toContain("我们想完成第 3 集脚本和分镜");
      expect(f.llmRequests[0]?.prompt).toContain("海报初稿已确认");
      expect(f.counters.observeCalls).toBe(2);
      expect(f.counters.dataReadEventsCalls).toBe(2);
      expect(f.counters.leaseDisposeCalls).toBe(2);
      expect(f.counters.handleCloseCalls).toBe(0);
    } finally {
      f.host.sessionPersistence!.open = originalOpen;
    }
  });

  it("records a real warning and skips a session only when every read source fails", async () => {
    const f = fixture();
    const persistence = f.host.sessionPersistence!;
    const query = f.host.sessionQuery!;
    const originalOpen = persistence.open!;
    const originalObserve = query.observeSession!;
    persistence.open = async (sessionId: string) => {
      if (sessionId === "host-s1") throw new Error("open failed for host-s1");
      return originalOpen(sessionId, "read");
    };
    query.observeSession = async (sessionId: string, options?: { readonly projectionMode?: string }) => {
      if (sessionId === "host-s1") {
        f.counters.observeCalls += 1;
        throw new Error("observe failed for host-s1");
      }
      return originalObserve(sessionId, options);
    };
    try {
      const analysis = await f.service.analyze({ clientRequestId: "req-both-fail", workspaceIds: ["ws-a"], sessionIds: [] });
      // host-s1 was unreadable through both sources; host-s2 still read through the persistence handle.
      expect(analysis.draft.sessions.map((s) => s.hostSessionId)).toEqual(["host-s2"]);
      expect(analysis.warnings.join(" ")).toContain("会话「第 3 集脚本讨论」读取失败，未纳入本次归纳。");
      expect(f.llmRequests[0]?.prompt).not.toContain("第 3 集脚本");
      expect(f.counters.observeCalls).toBe(1); // only host-s1 needed the lease fallback (and it failed)
      expect(f.counters.leaseDisposeCalls).toBe(0);
      expect(f.counters.handleCloseCalls).toBe(1); // host-s2 read + closed its real handle once
    } finally {
      persistence.open = originalOpen;
      query.observeSession = originalObserve;
    }
  });
});

describe("P2 (N5) only published mounted functions are usable", () => {
  it("excludes a bot whose only mounted function is not published and keeps unpublished names out of prompts", async () => {
    const f = fixture();
    const cat = await f.service.catalog();
    expect(cat.bots.map((b) => b.botId)).toEqual(["bot-flagship", "bot-pm"]);
    expect(cat.bots.some((b) => b.botId === "bot-draft-only")).toBe(false);
    const flagship = cat.bots.find((b) => b.botId === "bot-flagship")!;
    expect(flagship.mountedFunctions.map((m) => m.name)).toEqual(["剧本策划"]);
    expect(flagship.mountedFunctions.some((m) => m.status !== "published")).toBe(false);

    const analysis = await f.service.analyze({ clientRequestId: "req-published-only", workspaceIds: ["ws-a"], sessionIds: [] });
    const prompt = f.llmRequests[0]?.prompt ?? "";
    expect(prompt).toContain("剧本策划");
    expect(prompt).toContain("海报设计");
    expect(prompt).not.toContain("未发布职能名");
    expect(prompt).not.toContain("只挂了草稿职能");
    expect(analysis.bots.some((b) => b.botId === "bot-draft-only")).toBe(false);
  });
});
