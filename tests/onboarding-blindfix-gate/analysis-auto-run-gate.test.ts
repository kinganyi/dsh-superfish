/**
 * P1-6 server-side first-run gate guard for `POST /analysis/auto-run` (`action: "start"`).
 *
 * Drives the real panel handler + `tryHandleEvolutionAnalysisRoutes` with a mocked
 * `analysisAutoRunner` and `firstRunGate` port. Proves:
 *  - pending + failed/invalid release -> 500 FIRST_RUN_GATE_RESUME_FAILED and `start` never runs;
 *  - pending + successful explicit release -> `start` runs exactly once;
 *  - readPending false (legacy / already released) -> starts directly without calling allow;
 *  - stop never releases the gate;
 *  - non-owner is rejected 403 before any port/runner call;
 *  - an absent port (older direct-call tests) keeps the original flow.
 */
import { describe, expect, it, vi } from "vitest";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
  type PanelRouteDeps,
  type WebServerPeerLike,
} from "../../src/host/panel-routes.ts";
import { EffectsOutbox } from "../../src/app/effects-outbox.ts";
import { FIRST_RUN_GATE_EXPLICIT_TRIGGERS } from "../../src/app/onboarding/first-run-gate/index.ts";

const OWNER: WebServerPeerLike = { id: "owner-peer", principal: { kind: "owner", id: "human-owner-1" } };
const PET: WebServerPeerLike = { id: "pet-peer", principal: { kind: "pet", id: "pet-1" } };
const AUTO_RUN = "/analysis/auto-run";
const RESUME_FAILED_MESSAGE = "首启后台恢复未完成，请稍后重试。";

type GatePort = NonNullable<PanelRouteDeps["firstRunGate"]>;

interface PanelResponse {
  readonly status: number;
  readonly body: any;
  readonly text: string;
}

function makeRunner() {
  return {
    start: vi.fn((groupKind: string, options: Record<string, unknown>) => ({
      ok: true as const,
      state: { groupKind, status: "running", options },
    })),
    stop: vi.fn((groupKind: string) => ({
      ok: true as const,
      state: { groupKind, status: "stopped" },
    })),
    getStates: vi.fn(() => []),
    hasActiveRun: vi.fn(() => false),
  };
}

function handlerFor(options: {
  readonly gate?: GatePort;
  readonly runner?: ReturnType<typeof makeRunner>;
} = {}): { handler: PanelRequestHandler; runner: ReturnType<typeof makeRunner> } {
  const runner = options.runner ?? makeRunner();
  const handler = createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: {} as never,
    ctx: {},
    outbox: new EffectsOutbox(),
    analysisAutoRunner: runner as never,
    ...(options.gate ? { firstRunGate: options.gate } : {}),
  } as PanelRouteDeps);
  return { handler, runner };
}

async function call(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<PanelResponse> {
  let status = 0;
  let text = "";
  const req = {
    method,
    url: `${DEFAULT_PANEL_API_PREFIX}${path}`,
    headers: {},
    ...(body !== undefined ? { body } : {}),
  } as never;
  const res: any = {
    destroyed: false,
    writeHead(code: number) {
      status = code;
      return this;
    },
    setHeader() {
      return this;
    },
    end(payload?: unknown) {
      text = typeof payload === "string" ? payload : String(payload ?? "");
      return this;
    },
    on() {
      return this;
    },
    once() {
      return this;
    },
    off() {
      return this;
    },
  };
  await handler(req, res, peer);
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status, body: parsed, text };
}

const START_BODY = { action: "start", groupKind: "corpus_triage", order: "newest", includeSubagents: false };

describe("POST /analysis/auto-run start · first-run gate guard", () => {
  it("pending gate: a successful explicit release (startTask) is required before the runner starts once", async () => {
    const allowExplicit = vi.fn(async (_trigger: string) => ({ changed: true, pending: false as const }));
    const { handler, runner } = handlerFor({
      gate: { readPending: () => true, allowExplicit: allowExplicit as unknown as GatePort["allowExplicit"] },
    });
    const res = await call(handler, OWNER, "POST", AUTO_RUN, START_BODY);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data).toMatchObject({ groupKind: "corpus_triage", status: "running" });
    expect(allowExplicit.mock.calls).toEqual([[FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask]]);
    expect(runner.start).toHaveBeenCalledTimes(1);
    expect(runner.start.mock.calls[0]?.[0]).toBe("corpus_triage");
    expect(runner.start.mock.calls[0]?.[1]).toEqual({ order: "newest", includeSubagents: false });
  });

  it("pending gate: release throw, malformed outcome or pending-read throw returns 500 FIRST_RUN_GATE_RESUME_FAILED and never starts", async () => {
    const runner = makeRunner();
    const cases: Array<{ readonly label: string; readonly gate: GatePort }> = [
      {
        label: "allowExplicit throws",
        gate: {
          readPending: () => true,
          allowExplicit: (async () => {
            throw new Error("resume failed at I:\\Users\\secret\\control.sqlite");
          }) as unknown as GatePort["allowExplicit"],
        },
      },
      {
        label: "outcome still pending",
        gate: {
          readPending: () => true,
          allowExplicit: (async () => ({ changed: true, pending: true })) as unknown as GatePort["allowExplicit"],
        },
      },
      {
        label: "outcome changed non-boolean",
        gate: {
          readPending: () => true,
          allowExplicit: (async () => ({ changed: "yes", pending: false })) as unknown as GatePort["allowExplicit"],
        },
      },
      {
        label: "outcome null",
        gate: {
          readPending: () => true,
          allowExplicit: (async () => null) as unknown as GatePort["allowExplicit"],
        },
      },
      {
        label: "readPending throws",
        gate: {
          readPending: () => {
            throw new Error("settings read failed");
          },
          allowExplicit: (async () => ({ changed: true, pending: false })) as unknown as GatePort["allowExplicit"],
        },
      },
      {
        label: "readPending non-boolean malformed",
        gate: {
          readPending: () => "yes" as unknown as boolean,
          allowExplicit: (async () => ({ changed: true, pending: false })) as unknown as GatePort["allowExplicit"],
        },
      },
    ];
    for (const testCase of cases) {
      const { handler, runner: caseRunner } = handlerFor({ gate: testCase.gate, runner });
      const res = await call(handler, OWNER, "POST", AUTO_RUN, START_BODY);
      expect(res.status, testCase.label).toBe(500);
      expect(res.body.ok, testCase.label).toBe(false);
      expect(res.body.data, testCase.label).toBeNull();
      expect(res.body.error.code, testCase.label).toBe("FIRST_RUN_GATE_RESUME_FAILED");
      expect(res.body.error.message, testCase.label).toBe(RESUME_FAILED_MESSAGE);
      expect(res.body.error.message, testCase.label).not.toContain("secret");
      expect(res.body.error.message, testCase.label).not.toContain("control.sqlite");
      expect(caseRunner.start, testCase.label).not.toHaveBeenCalled();
    }
    expect(runner.start).not.toHaveBeenCalled();
  });

  it("readPending false (legacy / already released) starts directly without calling allowExplicit", async () => {
    const allowExplicit = vi.fn(async () => ({ changed: true, pending: false as const }));
    const { handler, runner } = handlerFor({
      gate: { readPending: () => false, allowExplicit: allowExplicit as unknown as GatePort["allowExplicit"] },
    });
    const res = await call(handler, OWNER, "POST", AUTO_RUN, START_BODY);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(allowExplicit).not.toHaveBeenCalled();
    expect(runner.start).toHaveBeenCalledTimes(1);
  });

  it("stop never releases the gate and still calls runner.stop once", async () => {
    const allowExplicit = vi.fn(async () => ({ changed: true, pending: false as const }));
    const { handler, runner } = handlerFor({
      gate: { readPending: () => true, allowExplicit: allowExplicit as unknown as GatePort["allowExplicit"] },
    });
    const res = await call(handler, OWNER, "POST", AUTO_RUN, { action: "stop", groupKind: "corpus_triage" });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(allowExplicit).not.toHaveBeenCalled();
    expect(runner.stop).toHaveBeenCalledTimes(1);
    expect(runner.start).not.toHaveBeenCalled();
  });

  it("non-owner callers are rejected 403 before any gate read, release or runner start", async () => {
    const readPending = vi.fn(() => true);
    const allowExplicit = vi.fn(async () => ({ changed: true, pending: false as const }));
    const { handler, runner } = handlerFor({
      gate: { readPending, allowExplicit: allowExplicit as unknown as GatePort["allowExplicit"] },
    });
    for (const peer of [PET, undefined] as const) {
      const res = await call(handler, peer, "POST", AUTO_RUN, START_BODY);
      expect(res.status).toBe(403);
      expect(res.body.ok).toBe(false);
    }
    expect(readPending).not.toHaveBeenCalled();
    expect(allowExplicit).not.toHaveBeenCalled();
    expect(runner.start).not.toHaveBeenCalled();
  });

  it("absent firstRunGate port keeps the original flow (older direct-call tests)", async () => {
    const { handler, runner } = handlerFor();
    const res = await call(handler, OWNER, "POST", AUTO_RUN, START_BODY);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(runner.start).toHaveBeenCalledTimes(1);
  });
});
