import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HomeService } from "../src/app/home-service.ts";
import { CompanionContextV2Error } from "../src/app/companion-context-adapter.ts";
import { createCharEstimateCounter, type ContextTokenBudget } from "../src/app/companion-context.ts";
import { CompanionAttemptStore } from "../src/storage/companion-attempt-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const helperState = vi.hoisted(() => ({
  timeoutResult: null as null | Record<string, unknown>,
}));

vi.mock("../src/app/llm-runtime-helper.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/app/llm-runtime-helper.ts")>();
  return {
    ...actual,
    streamLlmText: async (...args: Parameters<typeof actual.streamLlmText>) => {
      if (helperState.timeoutResult) return helperState.timeoutResult;
      return actual.streamLlmText(...args);
    },
  };
});

const OWNER = "owner-timeout-test";
const SIGNAL = new AbortController().signal;
const cleanups: Array<() => void> = [];

afterEach(() => {
  helperState.timeoutResult = null;
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

describe("Companion attempt integration — timeout result after sent", () => {
  it("T1: a helper-reported timeout after markSent records unknown(provider_timeout) and throws CONTEXT_MODEL_TIMEOUT", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-attempt-timeout-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
    cleanups.push(() => storage.close());
    const store = new CompanionStore(storage.controlDb);
    store.configure({ modelRef: "test/one", allowContext: true, quiet: false });
    const selfStore = new CompanionSelfStore(storage.controlDb, { ownerId: OWNER });
    const attempts = new CompanionAttemptStore(storage.controlDb, { ownerId: OWNER });
    const budget: ContextTokenBudget = {
      contextWindowSource: "test-window-declared-by-caller",
      inputWindowTokens: 80_000,
      outputReserveTokens: 8_000,
      safetyMarginTokens: 2_000,
      toolSchemaReserveTokens: 4_000,
      ...createCharEstimateCounter(),
    };
    let modelCalls = 0;
    const llm = {
      async *stream() {
        modelCalls += 1;
        yield { type: "text-delta", delta: JSON.stringify({ text: "不应到达" }) };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    const events: string[] = [];
    const begin = attempts.begin.bind(attempts);
    const markSent = attempts.markSent.bind(attempts);
    const markUnknown = attempts.markUnknown.bind(attempts);
    vi.spyOn(attempts, "begin").mockImplementation((input) => { events.push("begin"); return begin(input); });
    vi.spyOn(attempts, "markSent").mockImplementation((id, input) => { events.push("markSent"); return markSent(id, input); });
    vi.spyOn(attempts, "markUnknown").mockImplementation((id, input) => { events.push("markUnknown"); return markUnknown(id, input); });

    helperState.timeoutResult = {
      ok: false, text: "", finishKind: "error", timedOut: true, threw: false, errorMsg: "private timeout detail",
    };
    const home = new HomeService(store, {
      engine: {} as never, llm: llm as never, agents: null, agentDefaultModel: null,
      contextV2: { selfStore, tokenBudget: budget, attemptStore: attempts },
    });
    let thrown: unknown;
    try {
      await home.ask({ requestId: "timeout-1", text: "超时问题" }, SIGNAL);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CompanionContextV2Error);
    expect((thrown as CompanionContextV2Error).code).toBe("CONTEXT_MODEL_TIMEOUT");
    expect((thrown as Error).message).not.toContain("private timeout detail");
    expect(events).toEqual(["begin", "markSent", "markUnknown"]);
    expect(modelCalls).toBe(0); // streamLlmText was replaced by the timeout result; no assistant reply was produced.
    const attempt = attempts.getByRequestId("timeout-1")!;
    expect(attempt.state).toBe("unknown");
    expect(attempt.errorCode).toBe("provider_timeout");
    expect(attempt.sentAt).not.toBeNull();
    expect(attempt.assistantMessageId).toBeNull();
    expect(attempt.turnId).toBeNull();
    expect(store.threads()).toHaveLength(0);
    const failedRun = attempts.getModelRun(attempt.id)!;
    expect(failedRun).toMatchObject({
      engine: "direct", providerRoute: "test", modelRef: "one", finishKind: "error",
      errorCode: "provider_timeout", inputTokens: null, outputTokens: null,
      firstTokenAt: null, firstTokenMs: null,
    });

    // Replaying the same requestId is blocked with ATTEMPT_UNKNOWN and never reaches the helper.
    const replayError = await home.ask({ requestId: "timeout-1", text: "超时问题" }, SIGNAL).then(
      () => null, (error: unknown) => error,
    );
    expect(replayError).toMatchObject({ code: "ATTEMPT_UNKNOWN" });
    expect(events).toEqual(["begin", "markSent", "markUnknown", "begin"]);
  });
});
