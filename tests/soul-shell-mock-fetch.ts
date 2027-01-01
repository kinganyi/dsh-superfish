/**
 * Unified multi-domain fetch mock for soul-shell integration & regression tests.
 *
 * Reuses the five domains' own pure fixture/mock-server factories (importing them has no global
 * stub side effects) and routes requests deterministically by method + path. Never performs any
 * real network call (external absolute URLs such as StarEntry's GitHub endpoint get a local stub).
 */
import { vi } from "vitest";
import { makeBackend, type MockBackend } from "./soul-s1-mock-backend";
import { createFixtureServer, type MockApiServer } from "./soul-s3-mock-api";
import { createMockServer, type MockState } from "./soul-s4-fixtures";

export interface RecordedMockCall {
  readonly url: string;
  readonly path: string;
  readonly method: string;
  readonly body: unknown;
}

export interface MockSessionRow {
  readonly sessionUid: string;
  readonly host: string;
  readonly sessionId: string;
  readonly botId: string;
  readonly botName: string;
  readonly projectId: string | null;
  readonly projectKey: string | null;
  readonly streamId: string | null;
  readonly parentSessionUid: string | null;
  readonly cwd: string | null;
  readonly title: string | null;
  readonly status: "opening" | "active" | "idle" | "closed" | "lost";
  readonly timelineSummary: null;
  readonly openedAt: string;
  readonly lastSeenAt: string | null;
  readonly closedAt: string | null;
}

export interface UnhandledMockRequest {
  readonly method: string;
  readonly path: string;
  readonly url: string;
  readonly reason: "unmatched-fallback" | "unmocked-write";
}

export interface SoulShellMockController {
  readonly fetchMock: ReturnType<typeof vi.fn>;
  readonly calls: RecordedMockCall[];
  readonly nonGetCalls: () => RecordedMockCall[];
  readonly getUnhandledMockRequests: () => UnhandledMockRequest[];
  readonly resetUnhandledMockRequests: () => void;
  readonly s1: MockBackend;
  readonly s3: MockApiServer;
  readonly s4State: MockState;
  readonly sessions: MockSessionRow[];
  pendingCount: number;
  install: () => void;
  uninstall: () => void;
}

export const MOCK_TS = "2026-12-30T08:00:00.000Z";

const activeUnhandledRequests: UnhandledMockRequest[] = [];

/** Requests that fell through every explicit route into the mock's fallback (or unmocked write). */
export function getUnhandledMockRequests(): UnhandledMockRequest[] {
  return [...activeUnhandledRequests];
}

export function resetUnhandledMockRequests(): void {
  activeUnhandledRequests.length = 0;
}

function jsonResponse(data: unknown, status = 200): Response {
  const payload = status >= 200 && status < 300
    ? { ok: true, data, error: null, meta: { durationMs: 1, ts: MOCK_TS } }
    : { ok: false, data: null, error: { code: "MOCK_FAIL", message: String((data as { message?: unknown })?.message ?? "mock failure") }, meta: { durationMs: 1, ts: MOCK_TS } };
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function errorResponse(status: number, code: string, message: string): Response {
  return new Response(
    JSON.stringify({ ok: false, data: null, error: { code, message }, meta: { durationMs: 1, ts: MOCK_TS } }),
    { status, headers: { "content-type": "application/json" } },
  );
}

function rawUrlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input && typeof (input as Request).url === "string") return (input as Request).url;
  return String(input);
}

export function createSoulShellMock(options: { pendingCount?: number } = {}): SoulShellMockController {
  activeUnhandledRequests.length = 0;
  const s1 = makeBackend();
  const s3 = createFixtureServer();
  const s4 = createMockServer();
  const s4State = s4.state;

  const calls: RecordedMockCall[] = [];
  const flagship = s4State.bots.find((b: { isFlagship?: boolean }) => b.isFlagship === true) as { botId: string; name: string } | undefined;
  const flagshipBotId = flagship?.botId ?? "bot_flagship";
  const flagshipBotName = flagship?.name ?? "超级肥鱼";

  const sessions: MockSessionRow[] = [
    {
      sessionUid: "su-flagship-1",
      host: "dsh",
      sessionId: "host-flagship-1",
      botId: flagshipBotId,
      botName: flagshipBotName,
      projectId: null,
      projectKey: null,
      streamId: null,
      parentSessionUid: null,
      cwd: null,
      title: "超级肥鱼日常会话",
      status: "active",
      timelineSummary: null,
      openedAt: "2026-12-30T07:00:00.000Z",
      lastSeenAt: "2026-12-30T11:30:00.000Z",
      closedAt: null,
    },
    {
      sessionUid: "su-flagship-older",
      host: "dsh",
      sessionId: "host-flagship-older",
      botId: flagshipBotId,
      botName: flagshipBotName,
      projectId: null,
      projectKey: null,
      streamId: null,
      parentSessionUid: null,
      cwd: null,
      title: "较早的本体会话",
      status: "idle",
      timelineSummary: null,
      openedAt: "2026-12-30T05:00:00.000Z",
      lastSeenAt: "2026-12-30T08:00:00.000Z",
      closedAt: null,
    },
    {
      sessionUid: "su-work-uid-1",
      host: "dsh",
      sessionId: "host-work-1",
      botId: "bot_designer",
      botName: "体验设计师",
      projectId: "p-a",
      projectKey: "ka",
      streamId: null,
      parentSessionUid: null,
      cwd: null,
      title: "封面打磨会话",
      status: "idle",
      timelineSummary: null,
      openedAt: "2026-12-30T06:00:00.000Z",
      lastSeenAt: "2026-12-30T10:00:00.000Z",
      closedAt: null,
    },
  ];

  const ctrl: SoulShellMockController = {
    fetchMock: undefined as unknown as ReturnType<typeof vi.fn>,
    calls,
    nonGetCalls: () => calls.filter((c) => c.method !== "GET"),
    getUnhandledMockRequests,
    resetUnhandledMockRequests,
    s1,
    s3,
    s4State,
    sessions,
    pendingCount: options.pendingCount ?? 0,
    install: () => {
      vi.stubGlobal("fetch", ctrl.fetchMock);
    },
    uninstall: () => {
      vi.unstubAllGlobals();
    },
  };

  const analysisOverview = {
    vaultTotalDocs: 12,
    vaultAnalyzedDocs: 8,
    corpusTotalSegments: 90,
    corpusTriagedSegments: 50,
    corpusHighValueSegments: 14,
    corpusJunkSegments: 36,
    analystSessionsExcluded: 0,
    recentBatches: [],
  };

  const corpusStorageDto = {
    backfill: { running: false },
    adapters: [],
    coldVolumes: [],
    missingVolumesCount: 0,
    hotDbBytes: 1024,
    hotMaxBytes: 1_610_612_736,
    hotUsageRatio: 0.01,
    dialogueSegments: 10,
    toolSummarySegments: 2,
    totalSessions: 3,
    corpusRoot: "/mock/corpus",
    tieringConfig: {
      hotRetentionDays: 180,
      hotMaxBytes: 1_610_612_736,
      toolSummaryRetentionDays: 90,
      includeReasoning: false,
    },
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = rawUrlOf(input);
    const method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const u = new URL(rawUrl, "http://localhost");

    // Never allow any external URL to reach the network (e.g. StarEntry GitHub repo stats).
    if ((u.protocol === "https:" || u.protocol === "http:") && rawUrl.startsWith("http") && u.hostname !== "localhost" && u.hostname !== "127.0.0.1") {
      calls.push({ url: rawUrl, path: u.pathname, method, body: null });
      return new Response(JSON.stringify({ stargazers_count: 42 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    const fullPath = u.pathname;
    let path = fullPath;
    if (path.startsWith("/superfish/api")) path = path.slice("/superfish/api".length) || "/";
    let body: unknown = undefined;
    if (typeof init?.body === "string" && init.body.trim()) {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    calls.push({ url: rawUrl, path: fullPath, method, body });

    // IngestProgressCard uses apiGet on `${apiBase}/ingest/runs/status`.
    if (method === "GET" && (path === "/v3/ingest/runs/status" || path === "/ingest/runs/status")) {
      const runId = u.searchParams.get("runId") ?? "run_demo";
      return jsonResponse({
        runId,
        status: "completed",
        directoryName: "演示目录",
        totalFiles: 3,
        processedFiles: 3,
        succeededFiles: 3,
        failedFiles: 0,
        skippedCount: 0,
        pendingFiles: 0,
        notePreview: [],
        memoryPreview: [],
        files: [],
      });
    }

    // Joint-tree seam adaptation: card_dismissed=true keeps card collapsed by default so shell tests stay focused.
    if (method === "GET" && path === "/onboarding/guide-preferences") {
      return jsonResponse({
        preferences: {
          schema_version: 1,
          version: "phase1",
          guide_intro_seen: false,
          guide_intro_version: null,
          guide_intro_seen_at: null,
          card_dismissed: true,
          card_dismissed_version: "phase1",
          card_dismissed_at: MOCK_TS,
          card_completed: false,
          card_completed_version: null,
          card_completed_at: null,
          active_task: null,
          task_pointers: { project: null, memory: null, corpus: null },
          run_history: [],
          updated_at: MOCK_TS,
        },
        currentVersion: "phase1",
      });
    }
    if (method === "GET" && path === "/sessions") {
      return jsonResponse(sessions);
    }
    if (method === "GET" && path === "/overview") {
      return jsonResponse({ counts: { pendingDecisions: ctrl.pendingCount, readyDecisions: ctrl.pendingCount, memories: 12 } });
    }

    // Merged evolution inbox serving BOTH S3 (memory admission proposals) and S5 (growth stage).
    if (method === "GET" && path === "/evolution/inbox") {
      return jsonResponse({
        ready: s3.ready,
        brewing: s3.brewing,
        highRiskApprovals: [],
        metrics: {
          readyCount: s3.ready.length,
          brewingCount: s3.brewing.length,
          adoptedTotal: 2,
          editAdoptedTotal: 1,
          rejectedTotal: 1,
          signalsDistilled: 1,
          activeCases: 2,
        },
        recentSignals: [],
        signalsTotal: 0,
        signalsTotalDistilled: 0,
        analysisOverview,
        maxReadyPerScope: 5,
      });
    }
    if (method === "GET" && path === "/analysis/auto-run") return jsonResponse({ runs: [] });
    if (method === "GET" && path === "/analysis/overview") return jsonResponse(analysisOverview);
    if (method === "GET" && path === "/evolution/tasks") return jsonResponse([]);
    if (method === "GET" && path === "/evolution/signals") return jsonResponse({ items: [], total: 0, limit: 50, offset: 0, hasMore: false });
    if (method === "GET" && path === "/corpus/overview") return jsonResponse(corpusStorageDto);
    if (method === "GET" && path.startsWith("/provenance/") && !path.startsWith("/provenance/admission/") && !path.startsWith("/provenance/memory/") && !path.startsWith("/provenance/corpus_segment/")) {
      return jsonResponse({ root: null, hop1: [] });
    }

    // Global search federated endpoint + library search.
    if (method === "GET" && path === "/search") {
      const q = u.searchParams.get("q") ?? "";
      const hits = q.includes("封面的冷暖") || q.toLowerCase().includes("m1")
        ? [{ id: "m1", source: "memory", title: "封面的冷暖落点", snippet: "海雾蓝要偏青灰半度", scopeLabel: "项目", aiVisible: true }]
        : q.includes("封面打磨")
          ? [{ id: "su-work-uid-1", source: "live_session", title: "封面打磨会话", snippet: "最近对话片段", scopeLabel: "会话", aiVisible: true }]
          : [];
      return jsonResponse({ hits, query: q, total: hits.length });
    }
    if (method === "GET" && path === "/library/search") return jsonResponse([]);

    // Settings endpoints.
    if (method === "GET" && path === "/settings/overview") {
      return jsonResponse({
        executors: [],
        budgets: [],
        deciders: [],
        policies: [],
        audits: [],
        backups: [],
        prefs: { quietMode: false, themeMode: "light" },
      });
    }
    if (method === "GET" && path === "/health") {
      return jsonResponse({ ok: true, version: "2.11.2", pluginVersion: "2.11.2", build: { gitCommit: "5626dc8b" } });
    }
    if (method === "GET" && path.startsWith("/doctor")) {
      return jsonResponse({ ok: true, checks: [], hashChainOk: true });
    }
    if (method === "GET" && path === "/storage/locations") {
      return jsonResponse({
        locations: { corpusRoot: "/mock/corpus", vaultRoot: "/mock/vault" },
        history: [],
        activeJob: null,
      });
    }
    if (method === "GET" && path === "/corpus/tokens") return jsonResponse([]);
    if (method === "GET" && path === "/corpus/access-logs") return jsonResponse([]);
    if (method === "GET" && path === "/stations") return jsonResponse([]);
    if (method === "GET" && path === "/loading-tips") return jsonResponse({ tips: ["保持画面呼吸感与留白"] });
    if (method === "GET" && path === "/agent-links/catalog") {
      return jsonResponse({
        devices: [{ deviceId: "local", label: "本机", online: true }],
        entries: [],
        directReady: false,
        commandReady: false,
      });
    }
    if (method === "GET" && path === "/agent-links/binding") return jsonResponse({ binding: null });
    if (method === "GET" && path === "/w3/storage/runtime/state") {
      return jsonResponse({ nodes: [], models: [], probeRuns: [], environment: null, executors: [] });
    }
    if (method === "POST" && path === "/library/warm") return jsonResponse({ warmed: true });
    if (method === "POST" && path === "/library/reveal") return jsonResponse({ secret: "demo-secret-123" });

    // S3 memory/vault/corpus/knowledge/provenance routes.
    if (
      path === "/memories"
      || path.startsWith("/memories/")
      || path.startsWith("/vault/")
      || path.startsWith("/n1/knowledge/")
      || path.startsWith("/provenance/admission/")
      || path.startsWith("/provenance/memory/")
      || path.startsWith("/provenance/corpus_segment/")
      || path === "/storage/reconcile"
    ) {
      return s3.fetch(input, init);
    }

    // Project roster: S1's goal-proposal discussion fetches /projects/:key/roster for S1 spaces,
    // while S4 partner positions query their own roster rows — route by owning space key.
    if (method === "GET" && path.startsWith("/projects/") && path.endsWith("/roster")) {
      const rawKey = decodeURIComponent(path.slice("/projects/".length, -"/roster".length));
      const belongsToS1 = s1.spaces.some((sp: { id: string; key: string }) => sp.id === rawKey || sp.key === rawKey);
      if (belongsToS1) return s1.fetchMock(input, init) as Promise<Response>;
      return s4.fetchMock(input, init) as Promise<Response>;
    }

    // S4 partners/functions/policies routes (never route S1's /n1/projects or classic /projects here).
    if (
      path === "/bots"
      || path.startsWith("/bots/")
      || path === "/functions"
      || path.startsWith("/functions/")
      || path === "/policies"
      || path.startsWith("/policies/")
      || path.startsWith("/n1/bots/") && !path.startsWith("/n1/bots/options")
      || path.startsWith("/n1/bot-functions/")
      || path.startsWith("/w3/partner/")
    ) {
      return s4.fetchMock(input, init) as Promise<Response>;
    }

    // S1 field/projects/library/outcomes routes (also serve WorksPage list endpoints).
    if (
      path === "/n1/projects"
      || path.startsWith("/n1/projects/")
      || path === "/projects"
      || path.startsWith("/projects/")
      || path.startsWith("/n1/outcomes/")
      || path === "/n1/bots/options"
      || path === "/library"
      || path.startsWith("/library/")
      || path.startsWith("/n1/deliveries/")
      || path.startsWith("/n1/w24/")
      || path.startsWith("/n1/executor") || path === "/n1/executor-catalog"
    ) {
      return s1.fetchMock(input, init) as Promise<Response>;
    }

    if (method !== "GET") {
      activeUnhandledRequests.push({ method, path: fullPath, url: rawUrl, reason: "unmocked-write" });
      return errorResponse(400, "UNMOCKED_WRITE", `未模拟的写请求：${method} ${path}`);
    }
    activeUnhandledRequests.push({ method, path: fullPath, url: rawUrl, reason: "unmatched-fallback" });
    return jsonResponse({});
  });

  ctrl.fetchMock = fetchMock;
  return ctrl;
}

export function installSoulShellMockFetch(options: { pendingCount?: number } = {}): SoulShellMockController {
  const ctrl = createSoulShellMock(options);
  ctrl.install();
  return ctrl;
}
