/**
 * Corpus triage `startAutoRun` explicit gate release contract (mock fetch at the shared
 * `requestSuperfishJson` transport boundary): pending gate -> GET gate then POST /allow
 * then POST /analysis/auto-run; allow failure short-circuits; non-pending / failed GET
 * keeps the original start; `stopAutoRun` is untouched.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCorpusTriageApi } from "../../src/client/onboarding/corpus-triage/api.ts";
import { makeAutoRunState } from "./../onboarding-corpus-triage-fixtures.ts";

interface CallRecord {
  readonly path: string;
  readonly method: string;
  readonly body: unknown;
}

interface MockReply {
  readonly status?: number;
  readonly body: unknown;
}

const GATE = "/superfish/api/onboarding/phase1/first-run-gate";
const ALLOW = `${GATE}/allow`;
const AUTO = "/superfish/api/analysis/auto-run";
const START_BODY = {
  action: "start",
  groupKind: "corpus_triage",
  order: "newest",
  includeSubagents: false,
};

function fakeResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as unknown as Response;
}

function installFetch(handler: (call: CallRecord) => MockReply): CallRecord[] {
  const calls: CallRecord[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : String(input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const call: CallRecord = { path: new URL(url, "http://local").pathname, method, body };
    calls.push(call);
    const reply = handler(call);
    return fakeResponse(reply.body, reply.status ?? 200);
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("corpus triage startAutoRun · explicit gate release", () => {
  it("pending gate: GET gate -> POST /allow {trigger} -> POST auto-run start, strictly in order", async () => {
    const state = makeAutoRunState({ status: "running", startedAt: "2026-12-30T17:00:00.000Z" });
    const calls = installFetch(({ path, method }) => {
      if (path === GATE && method === "GET") {
        return { body: { ok: true, data: { pending: true }, error: null } };
      }
      if (path === ALLOW && method === "POST") {
        return { body: { ok: true, data: { changed: true, pending: false }, error: null } };
      }
      if (path === AUTO && method === "POST") {
        return { body: { ok: true, data: state, error: null } };
      }
      return {
        status: 404,
        body: { ok: false, data: null, error: { code: "NOT_FOUND", message: `unexpected ${method} ${path}` } },
      };
    });

    const res = await createCorpusTriageApi("/superfish/api/v3").startAutoRun();
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.data).toEqual(state);
    expect(calls).toEqual([
      { path: GATE, method: "GET", body: undefined },
      { path: ALLOW, method: "POST", body: { trigger: "onboarding.start_task" } },
      { path: AUTO, method: "POST", body: START_BODY },
    ]);
  });

  it("returns the /allow failure as-is and never POSTs auto-run start", async () => {
    const calls = installFetch(({ path, method }) => {
      if (path === GATE && method === "GET") {
        return { body: { ok: true, data: { pending: true }, error: null } };
      }
      if (path === ALLOW && method === "POST") {
        return {
          status: 500,
          body: {
            ok: false,
            data: null,
            error: { code: "FIRST_RUN_GATE_ALLOW_FAILED", message: "首启后台恢复失败，请稍后重试。" },
          },
        };
      }
      if (path === AUTO && method === "POST") {
        return { body: { ok: true, data: makeAutoRunState({ status: "running" }), error: null } };
      }
      return {
        status: 404,
        body: { ok: false, data: null, error: { code: "NOT_FOUND", message: "unexpected" } },
      };
    });

    const res = await createCorpusTriageApi("/superfish/api").startAutoRun();
    expect(res).toMatchObject({
      ok: false,
      code: "FIRST_RUN_GATE_ALLOW_FAILED",
      message: "首启后台恢复失败，请稍后重试。",
    });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      `GET ${GATE}`,
      `POST ${ALLOW}`,
    ]);
  });

  it("pending false starts directly without /allow", async () => {
    const calls = installFetch(({ path, method }) => {
      if (path === GATE && method === "GET") {
        return { body: { ok: true, data: { pending: false }, error: null } };
      }
      if (path === AUTO && method === "POST") {
        return { body: { ok: true, data: makeAutoRunState({ status: "running" }), error: null } };
      }
      return {
        status: 404,
        body: { ok: false, data: null, error: { code: "NOT_FOUND", message: "unexpected" } },
      };
    });
    const res = await createCorpusTriageApi("/superfish/api/v3").startAutoRun();
    expect(res.ok).toBe(true);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      `GET ${GATE}`,
      `POST ${AUTO}`,
    ]);
    expect(calls[1]?.body).toEqual(START_BODY);
  });

  it.each([
    ["gate GET 500", { status: 500, body: { ok: false, data: null, error: { code: "FIRST_RUN_GATE_UNAVAILABLE", message: "首启后台开关服务暂不可用" } } }],
    ["gate GET 500 archive", { status: 500, body: { ok: false, data: null, error: { code: "FIRST_RUN_GATE_READ_FAILED", message: "读取失败" } } }],
    ["non-boolean pending string", { body: { ok: true, data: { pending: "true" }, error: null } }],
    ["missing pending field", { body: { ok: true, data: {}, error: null } }],
    ["data null", { body: { ok: true, data: null, error: null } }],
  ] as const)("fail-closed: %s returns ok:false and never POSTs /analysis/auto-run", async (_label, gateReply) => {
    const calls = installFetch(({ path, method }) => {
      if (path === GATE && method === "GET") return gateReply as MockReply;
      if (path === AUTO && method === "POST") {
        return { body: { ok: true, data: makeAutoRunState({ status: "running" }), error: null } };
      }
      return {
        status: 404,
        body: { ok: false, data: null, error: { code: "NOT_FOUND", message: "unexpected" } },
      };
    });
    const res = await createCorpusTriageApi("/superfish/api/v3").startAutoRun();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("FIRST_RUN_GATE_CHECK_FAILED");
      expect(res.message).toContain("无法确认首启后台开关状态");
    }
    expect(calls.filter((call) => call.method === "POST")).toEqual([]);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([`GET ${GATE}`]);
  });

  it("fail-closed on network failure: gate GET throws, returns ok:false and never POSTs auto-run", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input.url);
        calls.push(`${(init?.method ?? "GET").toUpperCase()} ${new URL(url, "http://local").pathname}`);
        throw new Error("connect ECONNREFUSED");
      }),
    );
    const res = await createCorpusTriageApi("/superfish/api").startAutoRun();
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("FIRST_RUN_GATE_CHECK_FAILED");
    expect(calls).toEqual([`GET ${GATE}`]);
  });

  it("stopAutoRun stays a single POST auto-run stop and never touches the gate", async () => {
    const calls = installFetch(({ path, method }) => {
      if (path === AUTO && method === "POST") {
        return { body: { ok: true, data: makeAutoRunState({ status: "stopped" }), error: null } };
      }
      return {
        status: 404,
        body: { ok: false, data: null, error: { code: "NOT_FOUND", message: "unexpected" } },
      };
    });

    const res = await createCorpusTriageApi("/superfish/api/v3").stopAutoRun();
    expect(res.ok).toBe(true);
    expect(calls).toEqual([
      { path: AUTO, method: "POST", body: { action: "stop", groupKind: "corpus_triage" } },
    ]);
  });
});
