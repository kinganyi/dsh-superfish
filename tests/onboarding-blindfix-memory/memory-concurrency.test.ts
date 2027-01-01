import { afterEach, describe, expect, it } from "vitest";
import type {
  MemoryIntakeModelPort,
  MemoryIntakeModelRequest,
  MemoryIntakeModelResult,
  MemoryIntakeRunStatus,
} from "../../src/app/onboarding/memory-intake/index.ts";
import { createFixture, createIntakeService, runCleanups } from "../onboarding-memory-intake/helpers.ts";

afterEach(() => runCleanups());

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs = 4000, label = "condition"): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await sleep(5);
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

interface PendingCall {
  readonly request: MemoryIntakeModelRequest;
  readonly d: Deferred<MemoryIntakeModelResult>;
}

function controlledPort(): { port: MemoryIntakeModelPort; calls: PendingCall[]; releases: Array<number | undefined> } {
  const calls: PendingCall[] = [];
  const port: MemoryIntakeModelPort = {
    label: "fake/deferred-model",
    classify(request: MemoryIntakeModelRequest): Promise<MemoryIntakeModelResult> {
      const d = deferred<MemoryIntakeModelResult>();
      calls.push({ request, d });
      return d.promise;
    },
  };
  return { port, calls, releases: [] };
}

function okResult(summary: string, usageTokens: number): MemoryIntakeModelResult {
  return { ok: true, summary, tags: ["模型标签"], relations: [], usageTokens, modelLabel: "fake/deferred-model" };
}

const ARTICLE = [
  "# 装修总则",
  "",
  "装修前要先确定预算与工期，再谈风格和材料。预算要留出至少一成的机动空间。",
  "",
  "水电改造属于隐蔽工程，验收合格后才能封槽。",
  "",
].join("\n");

describe("P1-4 pause/resume race — real abort, single-flight executor, no stale overwrite or double counting", () => {
  it("pause aborts the in-flight stream; resume discards the late result, reruns exactly once and counts progress/tokens once", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE }, autoStart: true });
    const { port, calls } = controlledPort();
    const svc = createIntakeService(f, { autoStart: true, modelPort: port });
    try {
      const started = await svc.startRun({ directoryName: f.handle, allowAiAnalysis: true, clientRequestId: "race-1" });
      expect(started.status).toBe("running");
      await waitFor(() => calls.length === 1, 4000, "first model call");
      expect(calls[0]!.request.signal.aborted).toBe(false);

      // Pause while the model stream is pending: the signal passed to classify must be aborted.
      const paused = svc.pause(started.runId);
      expect(paused.status).toBe("paused");
      expect(calls[0]!.request.signal.aborted).toBe(true);

      // Resume before the old stream settles: the resumed executor must wait for the cancelled
      // one, and must not issue a concurrent duplicate call.
      const resumed = svc.resume(started.runId);
      expect(resumed.status).toBe("running");
      await sleep(30);
      expect(calls.length).toBe(1);

      // The abandoned stream now returns a late "success": it must be discarded completely.
      calls[0]!.d.resolve(okResult("旧迟到摘要", 30));
      await waitFor(() => calls.length === 2, 4000, "rerun after resume");
      expect(calls[1]!.request.signal.aborted).toBe(false);
      expect(calls[1]!.request.fileName).toBe("a.md");

      calls[1]!.d.resolve(okResult("新完成摘要", 40));
      await waitFor(() => svc.getStatus(started.runId).status === "ready_for_confirm", 4000, "ready_for_confirm");
      const st: MemoryIntakeRunStatus = svc.getStatus(started.runId);
      // Exactly two model invocations total: one cancelled before pause, one completed after resume.
      expect(calls.length).toBe(2);
      expect(st.counts.ready).toBe(1);
      expect(st.progress.processed).toBe(1);
      expect(st.progress.percent).toBe(100);
      expect(st.items).toHaveLength(1);
      expect(st.items[0]!.summary).toBe("新完成摘要");
      expect(st.items[0]!.summaryStatus).toBe("ai");

      const stored = f.storage.controlDb.prepare(
        "SELECT status, processed_count, used_tokens FROM sf_ingest_runs WHERE run_id = ?",
      ).get(started.runId) as { status?: string; processed_count?: number; used_tokens?: number };
      expect(stored.status).toBe("ready_for_confirm");
      expect(Number(stored.processed_count)).toBe(1);
      expect(Number(stored.used_tokens)).toBe(40);
    } finally {
      svc.dispose();
    }
  });

  it("a second pause aborts the current in-flight stream and a later resume completes the remaining slice exactly once", async () => {
    const FILES = { "a.md": ARTICLE, "b.md": `${ARTICLE}\n第二篇补充：木工阶段要提前确认柜体尺寸。\n` };
    const f = createFixture({ files: FILES, autoStart: true });
    const { port, calls } = controlledPort();
    const svc = createIntakeService(f, { autoStart: true, modelPort: port });
    try {
      const started = await svc.startRun({ directoryName: f.handle, allowAiAnalysis: true, clientRequestId: "race-2" });
      await waitFor(() => calls.length === 1, 4000, "first call");
      // Finish slice 1.
      calls[0]!.d.resolve(okResult("第一篇摘要", 10));
      // The scheduler immediately advances to slice 2 and calls the model.
      await waitFor(() => calls.length === 2, 4000, "second call");
      expect(calls[1]!.request.fileName).toBe("b.md");
      await waitFor(() => svc.getStatus(started.runId).progress.processed === 1, 4000, "first step");

      // Pause while slice 2 stream pending -> aborted, state paused, process stopped.
      expect(svc.pause(started.runId).status).toBe("paused");
      expect(calls[1]!.request.signal.aborted).toBe(true);
      calls[1]!.d.resolve(okResult("第二篇迟到摘要", 50));
      await sleep(80);
      const paused = svc.getStatus(started.runId);
      expect(paused.status).toBe("paused");
      expect(paused.progress.processed).toBe(1);
      expect(paused.items.find((i) => i.relPath === "b.md")!.processed).toBe(false);
      expect(paused.items.find((i) => i.relPath === "b.md")!.summary).toBe("");
      expect(calls.length).toBe(2);
      const dbPaused = f.storage.controlDb.prepare(
        "SELECT processed_count, used_tokens FROM sf_ingest_runs WHERE run_id = ?",
      ).get(started.runId) as { processed_count?: number; used_tokens?: number };
      expect(Number(dbPaused.processed_count)).toBe(1);
      expect(Number(dbPaused.used_tokens)).toBe(10);

      // Resume: the remaining slice is rerun exactly once, with a fresh non-aborted signal.
      expect(svc.resume(started.runId).status).toBe("running");
      await waitFor(() => calls.length === 3, 4000, "third call after second resume");
      expect(calls[2]!.request.fileName).toBe("b.md");
      expect(calls[2]!.request.signal.aborted).toBe(false);
      calls[2]!.d.resolve(okResult("第二篇完成摘要", 20));
      await waitFor(() => svc.getStatus(started.runId).status === "ready_for_confirm", 4000, "ready after resume");
      const ready = svc.getStatus(started.runId);
      expect(ready.progress.processed).toBe(2);
      expect(ready.progress.percent).toBe(100);
      expect(ready.items.find((i) => i.relPath === "a.md")!.summary).toBe("第一篇摘要");
      expect(ready.items.find((i) => i.relPath === "b.md")!.summary).toBe("第二篇完成摘要");
      expect(calls.length).toBe(3);
      const dbReady = f.storage.controlDb.prepare(
        "SELECT processed_count, used_tokens FROM sf_ingest_runs WHERE run_id = ?",
      ).get(started.runId) as { processed_count?: number; used_tokens?: number };
      expect(Number(dbReady.processed_count)).toBe(2);
      // The two cancelled calls' token usage (30 / 50) must never be charged; only 10 + 20.
      expect(Number(dbReady.used_tokens)).toBe(30);
    } finally {
      svc.dispose();
    }
  });

  it("dispose() aborts an in-flight stream and a late result neither writes slices nor advances the cursor", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE }, autoStart: true });
    const { port, calls } = controlledPort();
    const svc = createIntakeService(f, { autoStart: true, modelPort: port });
    const started = await svc.startRun({ directoryName: f.handle, allowAiAnalysis: true, clientRequestId: "race-3" });
    await waitFor(() => calls.length === 1, 4000, "first call");
    svc.dispose();
    expect(calls[0]!.request.signal.aborted).toBe(true);
    calls[0]!.d.resolve(okResult("释放后迟到摘要", 99));
    await sleep(80);
    const stored = f.storage.controlDb.prepare(
      "SELECT status, processed_count, used_tokens, slices_json FROM sf_ingest_runs WHERE run_id = ?",
    ).get(started.runId) as { status?: string; processed_count?: number; used_tokens?: number; slices_json?: string };
    expect(Number(stored.processed_count)).toBe(0);
    expect(Number(stored.used_tokens)).toBe(0);
    const slices = JSON.parse(String(stored.slices_json)) as Array<{ processed: boolean; state: string; summary: string }>;
    expect(slices[0]!.processed).toBe(false);
    expect(slices[0]!.state).toBe("pending");
    expect(slices[0]!.summary).toBe("");
    expect(calls.length).toBe(1);
  });

  it("shares one in-flight execution for concurrent processNextSlice calls (no duplicate model call)", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE }, autoStart: false });
    const { port, calls } = controlledPort();
    const svc = createIntakeService(f, { autoStart: false, modelPort: port });
    try {
      const started = await svc.startRun({ directoryName: f.handle, allowAiAnalysis: true, clientRequestId: "single-flight-1" });
      const p1 = svc.processNextSlice(started.runId);
      const p2 = svc.processNextSlice(started.runId);
      const p3 = svc.processNextSlice(started.runId);
      await waitFor(() => calls.length === 1, 4000, "single model call");
      await sleep(20);
      expect(calls.length).toBe(1);
      calls[0]!.d.resolve(okResult("并发共享摘要", 12));
      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      expect(r1).toBe(true);
      expect(r2).toBe(true);
      expect(r3).toBe(true);
      expect(calls.length).toBe(1);
      const st = svc.getStatus(started.runId);
      expect(st.status).toBe("ready_for_confirm");
      expect(st.progress.processed).toBe(1);
      expect(st.items[0]!.summary).toBe("并发共享摘要");
    } finally {
      svc.dispose();
    }
  });
});
