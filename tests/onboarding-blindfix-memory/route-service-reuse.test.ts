import { afterEach, describe, expect, it } from "vitest";
import { createOnboardingPhase1MemoryRoute } from "../../src/host/routes/onboarding-phase1-memory.ts";
import type {
  MemoryIntakeModelPort,
  MemoryIntakeModelRequest,
  MemoryIntakeModelResult,
  MemoryIntakeRunStatus,
} from "../../src/app/onboarding/memory-intake/index.ts";
import { callRoute, createFixture, dataOf, runCleanups } from "../onboarding-memory-intake/helpers.ts";

afterEach(() => runCleanups());

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs = 4000, label = "condition"): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await sleep(5);
  }
}

const ARTICLE = [
  "# 装修总则",
  "",
  "装修前要先确定预算与工期，再谈风格和材料。预算要留出至少一成的机动空间。",
  "",
  "水电改造属于隐蔽工程，验收合格后才能封槽。",
  "",
].join("\n");

interface PendingCall {
  readonly request: MemoryIntakeModelRequest;
  resolve(value: MemoryIntakeModelResult): void;
}

describe("N3 — route service registry is process-global so module re-imports reuse the live instance", () => {
  it("two route factories (simulated HMR reload) over the same controlDb/handles share one service and one scheduler loop", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE }, autoStart: true });
    const calls: PendingCall[] = [];
    const port: MemoryIntakeModelPort = {
      label: "fake/hmr-model",
      classify(request: MemoryIntakeModelRequest): Promise<MemoryIntakeModelResult> {
        return new Promise((resolve) => { calls.push({ request, resolve }); });
      },
    };
    const options = { directoryGrants: f.grants, autoStart: true, pollMs: 5, modelPort: port };
    // Two separate factory closures simulate the route module being re-imported (HMR).
    const handler1 = createOnboardingPhase1MemoryRoute(options);
    const handler2 = createOnboardingPhase1MemoryRoute(options);
    const call1 = (method: string, path: string, body?: unknown) =>
      callRoute({ ...f, handler: handler1 } as typeof f, method, path, body);
    const call2 = (method: string, path: string, body?: unknown) =>
      callRoute({ ...f, handler: handler2 } as typeof f, method, path, body);

    try {
      const started = await call1("POST", "/onboarding/phase1/memory/runs/start", {
        directoryName: f.handle, allowAiAnalysis: true, clientRequestId: "hmr-1",
      });
      expect(started.status).toBe(200);
      const runId = dataOf<MemoryIntakeRunStatus>(started).runId;
      await waitFor(() => calls.length === 1, 4000, "first model call");

      // Resolving the service through the "reloaded" factory must return the SAME live instance:
      // otherwise its constructor would re-scan the running mi_ row and launch a second timer
      // that issues a duplicate classify call for the same slice.
      const latest = await call2("GET", "/onboarding/phase1/memory/runs/latest");
      expect(latest.status).toBe(200);
      expect(dataOf<MemoryIntakeRunStatus | null>(latest)?.runId).toBe(runId);
      await sleep(90);
      expect(calls.length).toBe(1);
      expect(calls[0]!.request.fileName).toBe("a.md");

      calls[0]!.resolve({ ok: true, summary: "HMR 复用摘要", tags: ["标签"], relations: [], usageTokens: 15, modelLabel: "fake/hmr-model" });
      let finalStatus: MemoryIntakeRunStatus | null = null;
      for (let i = 0; i < 80; i++) {
        const res = await call2("GET", `/onboarding/phase1/memory/runs/status?runId=${encodeURIComponent(runId)}`);
        finalStatus = dataOf<MemoryIntakeRunStatus>(res);
        if (finalStatus.status === "ready_for_confirm") break;
        await sleep(10);
      }
      expect(finalStatus?.status).toBe("ready_for_confirm");
      expect(finalStatus?.progress.processed).toBe(1);
      expect(finalStatus?.items[0]?.summary).toBe("HMR 复用摘要");
      expect(calls.length).toBe(1);
    } finally {
      // Ensure a pending stream (if any assertion failed early) cannot hang the test process.
      for (const c of calls) c.resolve({ ok: false, error: "cleanup" });
    }
  });
});
