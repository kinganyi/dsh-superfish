import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DshAgentDefaultModelLike,
  DshLlmGenerateOptions,
  DshLlmRuntimeLike,
  DshLlmStreamChunk,
} from "../../src/app/llm-runtime-helper.ts";
import {
  MemoryIntakeService,
  MODEL_UNAVAILABLE_MESSAGE,
  createDshMemoryIntakeModelPort,
} from "../../src/app/onboarding/memory-intake/index.ts";
import { createFixture, runCleanups } from "../onboarding-memory-intake/helpers.ts";

afterEach(() => runCleanups());

const GOOD_JSON = JSON.stringify({
  title: "装修总结",
  kind: "article",
  summary: "预算与水电要点",
  tags: ["装修"],
  relations: [],
});

function fakeStream(payload: string, capture?: (opts: DshLlmGenerateOptions) => void, usage?: Record<string, unknown>) {
  return vi.fn((opts: DshLlmGenerateOptions) => {
    capture?.(opts);
    return (async function* (): AsyncGenerator<DshLlmStreamChunk> {
      yield { type: "text-delta", delta: payload };
      yield { type: "finish", reason: { kind: "stop" }, ...(usage ? { usage } : {}) } as DshLlmStreamChunk;
    })();
  });
}

function req(fileName = "article.md") {
  return { fileName, content: "预算要留出机动空间，水电验收后才能封槽。", signal: new AbortController().signal };
}

describe("P1-5 default-model adapter — strict default route, never picks the first catalog entry", () => {
  it("never calls stream/listProviders/listModels when the default selection is missing, incomplete or throws", async () => {
    const cases: Array<{ name: string; model?: DshAgentDefaultModelLike | null }> = [
      { name: "no agentDefaultModel", model: undefined },
      { name: "null selection", model: { currentSelection: () => null } },
      { name: "throws", model: { currentSelection: () => { throw new Error("default model service broke"); } } },
      { name: "missing provider", model: { currentSelection: () => ({ provider: "", model: "first-model" }) } },
      { name: "missing model", model: { currentSelection: () => ({ provider: "first-provider", model: "" }) } },
      { name: "provider-less slash model", model: { currentSelection: () => ({ model: "first-provider/first-model" }) } },
    ];
    for (const c of cases) {
      const stream = fakeStream(GOOD_JSON);
      const listProviders = vi.fn(async () => ["first-provider"]);
      const listModels = vi.fn(async () => ["first-model"]);
      const llm: DshLlmRuntimeLike = { stream, listProviders, listModels };
      const port = createDshMemoryIntakeModelPort({
        llm,
        agentDefaultModel: c.model ?? null,
      });
      expect(port, c.name).not.toBeNull();
      expect(await port!.isAvailable?.(), c.name).toBe(false);
      const res = await port!.classify(req());
      expect(res.ok, c.name).toBe(false);
      expect(String(res.error), c.name).toContain("默认模型");
      expect(stream, c.name).not.toHaveBeenCalled();
      expect(listProviders, c.name).not.toHaveBeenCalled();
      expect(listModels, c.name).not.toHaveBeenCalled();
    }
  });

  it("rejects a default selection outside the host model catalog without calling stream", async () => {
    // isModelInCatalog false
    {
      const stream = fakeStream(GOOD_JSON);
      const llm: DshLlmRuntimeLike = {
        stream,
        listProviders: vi.fn(async () => ["first-provider"]),
        isModelInCatalog: vi.fn(async () => false),
      };
      const port = createDshMemoryIntakeModelPort({
        llm,
        agentDefaultModel: { currentSelection: () => ({ provider: "magpie", model: "not-in-catalog" }) },
      })!;
      expect(await port.isAvailable()).toBe(false);
      const res = await port.classify(req());
      expect(res.ok).toBe(false);
      expect(String(res.error)).toContain("不在宿主模型目录");
      expect(stream).not.toHaveBeenCalled();
      expect(await port.isAvailable()).toBe(false);
    }
    // listModels exists but does not contain the default model
    {
      const stream = fakeStream(GOOD_JSON);
      const llm: DshLlmRuntimeLike = {
        stream,
        listProviders: vi.fn(async () => ["first-provider"]),
        listModels: vi.fn(async () => ["other-model"]),
      };
      const port = createDshMemoryIntakeModelPort({
        llm,
        agentDefaultModel: { currentSelection: () => ({ provider: "magpie", model: "missing-model" }) },
      })!;
      expect(await port.isAvailable()).toBe(false);
      const res = await port.classify(req());
      expect(res.ok).toBe(false);
      expect(stream).not.toHaveBeenCalled();
    }
    // catalog check throws -> fail closed
    {
      const stream = fakeStream(GOOD_JSON);
      const llm: DshLlmRuntimeLike = {
        stream,
        isModelInCatalog: vi.fn(async () => { throw new Error("catalog db busy"); }),
      };
      const port = createDshMemoryIntakeModelPort({
        llm,
        agentDefaultModel: { currentSelection: () => ({ provider: "magpie", model: "m" }) },
      })!;
      expect(await port.isAvailable()).toBe(false);
      const res = await port.classify(req());
      expect(res.ok).toBe(false);
      expect(stream).not.toHaveBeenCalled();
    }
  });

  it("calls stream with the exact default provider/model when the default route is valid", async () => {
    let captured: DshLlmGenerateOptions | null = null;
    const stream = fakeStream(GOOD_JSON, (opts) => { captured = opts; });
    const llm: DshLlmRuntimeLike = {
      stream,
      isModelInCatalog: vi.fn(async (provider: string, model: string) => provider === "magpie" && model === "group/deepseek-v4.1-flash"),
      listProviders: vi.fn(async () => ["first-provider"]),
    };
    const port = createDshMemoryIntakeModelPort({
      llm,
      agentDefaultModel: { currentSelection: () => ({ provider: "magpie", model: "group/deepseek-v4.1-flash" }) },
    })!;
    expect(await port.isAvailable()).toBe(true);
    const res = await port.classify(req());
    expect(res.ok).toBe(true);
    expect(res.summary).toBe("预算与水电要点");
    expect(res.modelLabel).toBe("magpie/group/deepseek-v4.1-flash");
    expect(stream).toHaveBeenCalledTimes(1);
    expect(captured).not.toBeNull();
    expect(captured!.provider).toBe("magpie");
    expect(captured!.model).toBe("group/deepseek-v4.1-flash");
  });

  it("counts cacheReadTokens/cacheWriteTokens in usageTokens (disjoint DSH TokenUsage) while keeping legacy usage compatible", async () => {
    const withCache = fakeStream(GOOD_JSON, undefined, {
      inputTokens: 10, outputTokens: 5, cacheReadTokens: 7, cacheWriteTokens: 3,
    });
    const port = createDshMemoryIntakeModelPort({
      llm: { stream: withCache },
      agentDefaultModel: { currentSelection: () => ({ provider: "magpie", model: "m" }) },
    })!;
    const res = await port.classify(req());
    expect(res.ok).toBe(true);
    expect(res.usageTokens).toBe(25);

    // Legacy/provider responses without cache fields keep working: input + output only.
    const legacy = fakeStream(GOOD_JSON, undefined, { inputTokens: 10, outputTokens: 5 });
    const legacyPort = createDshMemoryIntakeModelPort({
      llm: { stream: legacy },
      agentDefaultModel: { currentSelection: () => ({ provider: "magpie", model: "m" }) },
    })!;
    const legacyRes = await legacyPort.classify(req());
    expect(legacyRes.ok).toBe(true);
    expect(legacyRes.usageTokens).toBe(15);

    // Non-number cache fields are safely counted as 0 instead of NaN / string concat.
    const odd = fakeStream(GOOD_JSON, undefined, {
      inputTokens: 10, outputTokens: 5, cacheReadTokens: null, cacheWriteTokens: "bad",
    });
    const oddPort = createDshMemoryIntakeModelPort({
      llm: { stream: odd },
      agentDefaultModel: { currentSelection: () => ({ provider: "magpie", model: "m" }) },
    })!;
    const oddRes = await oddPort.classify(req());
    expect(oddRes.ok).toBe(true);
    expect(oddRes.usageTokens).toBe(15);
  });
});

describe("P1-5 production wrapper — modelAvailable reflects real readiness (not merely non-null port)", () => {
  it("reports unavailable for the dynamic host wrappers while live llm/default model are absent, and recovers when mounted", async () => {
    let liveLlm: DshLlmRuntimeLike | null = null;
    let liveDefault: DshAgentDefaultModelLike | null = null;
    const dynamicLlm: DshLlmRuntimeLike = {
      get stream() { return typeof liveLlm?.stream === "function" ? liveLlm.stream.bind(liveLlm) : undefined; },
      get listProviders() { return typeof liveLlm?.listProviders === "function" ? liveLlm.listProviders.bind(liveLlm) : undefined; },
      get listModels() { return typeof liveLlm?.listModels === "function" ? liveLlm.listModels.bind(liveLlm) : undefined; },
      get isModelInCatalog() { return typeof liveLlm?.isModelInCatalog === "function" ? liveLlm.isModelInCatalog.bind(liveLlm) : undefined; },
    };
    const dynamicDefaultModel: DshAgentDefaultModelLike = {
      get currentSelection() { return typeof liveDefault?.currentSelection === "function" ? liveDefault.currentSelection.bind(liveDefault) : undefined; },
    };
    const stream = fakeStream(GOOD_JSON);
    const wrapperPort = createDshMemoryIntakeModelPort({ llm: dynamicLlm, agentDefaultModel: dynamicDefaultModel });
    // The wrapper object is non-null even when the underlying host services are missing...
    expect(wrapperPort).not.toBeNull();
    // ...but availability is honestly false and nothing is streamed.
    expect(await wrapperPort!.isAvailable()).toBe(false);
    const beforeMount = await wrapperPort!.classify(req());
    expect(beforeMount.ok).toBe(false);
    expect(String(beforeMount.error)).toContain(MODEL_UNAVAILABLE_MESSAGE);
    expect(stream).not.toHaveBeenCalled();

    // A real service built with the production wrapper must persist modelAvailable=false.
    const f = createFixture({ files: { "a.md": "# 标题\n\n预算要留出机动空间，水电验收后才能封槽。\n" }, model: null, autoStart: false });
    const svc = new MemoryIntakeService({
      controlDb: f.storage.controlDb,
      memoryDb: f.storage.memoryDb,
      dataDir: f.dataDir,
      engine: f.engine,
      directoryHandles: f.grants.handles,
      llm: dynamicLlm,
      agentDefaultModel: dynamicDefaultModel,
      autoStart: false,
    });
    try {
      const started = await svc.startRun({ directoryName: f.handle, allowAiAnalysis: true, clientRequestId: "avail-0" });
      expect(started.modelAvailable).toBe(false);
      expect(started.modelLabel).toBe("DSH 默认模型");
      expect(await svc.processNextSlice(started.runId)).toBe(true);
      const st = svc.getStatus(started.runId);
      expect(st.status).toBe("ready_for_confirm");
      expect(st.items[0]!.summaryStatus).toBe("failed");
      expect(st.items[0]!.summaryError).toContain(MODEL_UNAVAILABLE_MESSAGE);
      expect(st.modelAvailable).toBe(false);
      expect(stream).not.toHaveBeenCalled();

      // Mount live services lazily: the SAME wrapper port becomes available and uses the default.
      liveLlm = { stream, isModelInCatalog: vi.fn(async () => true) };
      liveDefault = { currentSelection: () => ({ provider: "magpie", model: "group/deepseek-v4.1-flash" }) };
      expect(await wrapperPort!.isAvailable()).toBe(true);
      const started2 = await svc.startRun({ directoryName: f.handle, allowAiAnalysis: true, clientRequestId: "avail-1" });
      expect(started2.modelAvailable).toBe(true);
      expect(await svc.processNextSlice(started2.runId)).toBe(true);
      const st2 = svc.getStatus(started2.runId);
      expect(st2.items[0]!.summaryStatus).toBe("ai");
      expect(st2.items[0]!.summary).toBe("预算与水电要点");
      expect(stream).toHaveBeenCalledTimes(1);
      expect(await svc.processNextSlice(started.runId)).toBe(false);
    } finally {
      svc.dispose();
    }
  });
});
