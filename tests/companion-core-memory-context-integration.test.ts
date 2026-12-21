import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCompanionContextV2AssemblyInput,
  buildCompanionContextV2Request,
  CompanionContextV2Error,
  CONTEXT_V2_PROTOCOL_INSTRUCTION,
  type CompanionContextV2Options,
} from "../src/app/companion-context-adapter.ts";
import {
  assembleCompanionContext,
  ContextAssemblerError,
  createCharEstimateCounter,
  type AssembledContext,
  type ContextCoreMemoryItem,
  type ContextTokenBudget,
} from "../src/app/companion-context.ts";
import { recordSource } from "../src/app/companion-evidence.ts";
import { HomeService } from "../src/app/home-service.ts";
import { inquireCompanion, type CompanionInquiry } from "../src/app/companion-inquiry.ts";
import { COMPANION_CORE_MEMORY_LIMITS } from "../src/domain/companion-core-memory.ts";
import type { CompanionMessage } from "../src/domain/companion.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { CompanionAttemptStore } from "../src/storage/companion-attempt-store.ts";
import { CompanionCoreMemoryStore } from "../src/storage/companion-core-memory-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const OWNER = "owner-core-memory-context";
const SIGNAL = new AbortController().signal;
const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

interface Harness {
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly store: CompanionStore;
  readonly selfStore: CompanionSelfStore;
  readonly attempts: CompanionAttemptStore;
  readonly core: CompanionCoreMemoryStore;
}

function openHarness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), "sf-core-memory-context-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const store = new CompanionStore(storage.controlDb);
  store.configure({ modelRef: "test/one", allowContext: true, quiet: false });
  const profile = store.profile();
  const selfStore = new CompanionSelfStore(storage.controlDb, { ownerId: OWNER });
  const attempts = new CompanionAttemptStore(storage.controlDb, { ownerId: OWNER });
  // Same wiring shape as the enabled Host runtime: existing control DB / owner / companion id.
  const core = new CompanionCoreMemoryStore(storage.controlDb, {
    ownerId: OWNER,
    companionId: profile.id,
  });
  return { dir, storage, store, selfStore, attempts, core };
}

function okData<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

function countRows(h: Harness, table: string): number {
  const row = h.storage.controlDb.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number };
  return Number(row.c);
}

function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => { throw new Error("expected promise to reject"); },
    (error: unknown) => error,
  );
}

function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected function to throw");
}

const CHAR_COUNTER = createCharEstimateCounter();

function budget(overrides: Partial<ContextTokenBudget> = {}): ContextTokenBudget {
  return {
    contextWindowSource: "test-core-memory-window-declared-by-caller",
    inputWindowTokens: 80_000,
    outputReserveTokens: 8_000,
    safetyMarginTokens: 2_000,
    toolSchemaReserveTokens: 4_000,
    ...CHAR_COUNTER,
    ...overrides,
  };
}

function options(
  h: Harness,
  overrides: Partial<CompanionContextV2Options> = {},
): CompanionContextV2Options {
  return {
    selfStore: h.selfStore,
    coreMemoryStore: h.core,
    tokenBudget: budget(),
    ...overrides,
  };
}

interface CapturedCall {
  readonly provider: string;
  readonly model: string;
  readonly system: string;
  readonly promptRaw: string;
  readonly prompt: any;
  readonly maxTokens: number | undefined;
}

function fakeLlm(respond: string | ((prompt: any, index: number) => string) = JSON.stringify({ text: "收到。" })) {
  const calls: CapturedCall[] = [];
  const stream = vi.fn((args: any) => (async function* () {
    const promptRaw = args.messages[0].content[0].text as string;
    let prompt: any = null;
    try { prompt = JSON.parse(promptRaw); } catch { /* captured raw is asserted separately */ }
    const index = calls.length;
    calls.push({
      provider: args.provider, model: args.model, system: args.system, promptRaw, prompt, maxTokens: args.maxTokens,
    });
    const raw = typeof respond === "function" ? respond(prompt, index) : respond;
    yield { type: "text-delta", delta: raw };
    yield { type: "finish", reason: { kind: "stop" } };
  })());
  return { llm: { stream }, calls, stream };
}

function inquiryFor(
  h: Harness,
  llm: unknown,
  overrides: Partial<CompanionInquiry> = {},
): CompanionInquiry {
  const profile = h.store.profile();
  return {
    engine: {} as never, llm: llm as never, agents: null, agentDefaultModel: null,
    modelRef: profile.modelRef, allowContext: profile.allowContext,
    identity: { id: profile.id, createdAt: profile.createdAt },
    history: [], includeLocalHistory: false,
    currentRecord: (id) => {
      const record = h.store.getRecord(id);
      return record ? { ...recordSource(record), done: record.done } : null;
    },
    records: [], text: "当前问题", signal: SIGNAL,
    ...overrides,
  };
}

function homeWith(
  h: Harness,
  llm: unknown,
  overrides: Partial<CompanionContextV2Options> = {},
): HomeService {
  return new HomeService(h.store, {
    engine: {} as never, llm: llm as never, agents: null, agentDefaultModel: null,
    contextV2: options(h, { attemptStore: h.attempts, ...overrides }),
  });
}

/** Parse the first JSON object of the adapter system message (the trusted stable prefix). */
function stableFrom(system: string): Record<string, any> {
  const cut = system.indexOf("\n\n");
  expect(cut).toBeGreaterThan(0);
  return JSON.parse(system.slice(0, cut)) as Record<string, any>;
}

describe("Companion core memory → Context V2 integration (real SQLite v29 + real assembler)", () => {
  it("CM01: owner-created active core memory is pinned in the stable system prefix and manifest, never in the volatile prompt", async () => {
    const h = openHarness();
    const migration = h.storage.controlDb.prepare(
      "SELECT version, name FROM sf_migrations WHERE version=28",
    ).get() as { version: number; name: string } | undefined;
    expect(migration?.name).toBe("0028_v43_companion_core_memory.sql");
    const entry = okData(h.core.createOwnerEntry({
      text: "主人要求所有答复先给结论。",
      category: "preference",
      sourceRefs: ["owner:profile"],
    }));
    expect(entry.status).toBe("active");
    expect(entry.version).toBe(1);

    const fake = fakeLlm(JSON.stringify({ text: "收到，先说结论。" }));
    const observed: AssembledContext[] = [];
    const home = homeWith(h, fake.llm, { observe: (assembled) => observed.push(assembled) });
    const turn = await home.ask({ requestId: "core-owner-1", text: "今天是周几？" }, SIGNAL);
    expect(turn.assistant.text).toBe("收到，先说结论。");
    expect(fake.calls).toHaveLength(1);
    expect(fake.stream).toHaveBeenCalledTimes(1);
    const call = fake.calls[0]!;
    const stable = stableFrom(call.system);
    expect(stable.coreMemory).toEqual([{ id: entry.id, version: 1, text: entry.text }]);
    expect(call.system.startsWith(observed[0]!.stablePrefixText + "\n\n")).toBe(true);
    expect(call.system.indexOf(CONTEXT_V2_PROTOCOL_INSTRUCTION)).toBeGreaterThan(call.system.indexOf(entry.text));
    expect(observed).toHaveLength(1);
    expect(observed[0]!.stablePrefix.coreMemory).toEqual(stable.coreMemory);
    expect(observed[0]!.manifest.stable.pinnedCoreMemory).toEqual([{ id: entry.id, version: 1 }]);
    expect(observed[0]!.manifest.includedDynamicMemoryIds).toEqual([]);
    expect(observed[0]!.manifest.dropped).toEqual([]);
    // The dynamic user JSON carries only workContext/evidence/volatileTail and never the core.
    expect(Object.keys(call.prompt)).toEqual(["workContext", "evidence", "volatileTail"]);
    expect(call.prompt.workContext.coreMemory).toEqual([]);
    expect(JSON.stringify(call.prompt)).not.toContain(entry.text);
    expect(JSON.stringify(call.prompt)).not.toContain(entry.id);
    // The real Attempt ledger records the successful v2 model turn.
    const attempt = h.attempts.getByRequestId("core-owner-1");
    expect(attempt).toMatchObject({
      state: "final",
      threadId: turn.thread.id,
      assistantMessageId: turn.assistant.id,
      turnId: turn.user.id,
      errorCode: null,
    });
  });

  it("CM02: a companion proposal stays out until the owner approves it; after approval it becomes pinned active memory at its new version", async () => {
    const h = openHarness();
    const proposal = okData(h.core.proposeFromCompanion({
      text: "主人提到晚间不希望被工作提醒打扰。",
      category: "boundary",
    }));
    expect(proposal.status).toBe("proposed");
    expect(proposal.approvedBy).toBeNull();
    expect(proposal.version).toBe(1);

    const fake = fakeLlm(JSON.stringify({ text: "好的。" }));
    const observed: AssembledContext[] = [];
    const home = homeWith(h, fake.llm, { observe: (assembled) => observed.push(assembled) });

    const before = await home.ask({ requestId: "core-proposal-before", text: "晚上提醒我加班。" }, SIGNAL);
    expect(before.assistant.text).toBe("好的。");
    expect(fake.calls).toHaveLength(1);
    expect(stableFrom(fake.calls[0]!.system).coreMemory).toEqual([]);
    expect(fake.calls[0]!.system).not.toContain(proposal.text);
    expect(fake.calls[0]!.promptRaw).not.toContain(proposal.text);
    expect(observed[0]!.manifest.stable.pinnedCoreMemory).toEqual([]);

    const approved = okData(h.core.approveProposal(proposal.id));
    expect(approved.status).toBe("active");
    expect(approved.approvedBy).toBe(OWNER);
    expect(approved.version).toBe(2);

    const after = await home.ask({ requestId: "core-proposal-after", text: "晚上提醒我加班。" }, SIGNAL);
    expect(after.assistant.text).toBe("好的。");
    expect(fake.calls).toHaveLength(2);
    const stable = stableFrom(fake.calls[1]!.system);
    expect(stable.coreMemory).toEqual([{ id: proposal.id, version: 2, text: proposal.text }]);
    expect(fake.calls[1]!.promptRaw).not.toContain(proposal.text);
    expect(observed[1]!.manifest.stable.pinnedCoreMemory).toEqual([{ id: proposal.id, version: 2 }]);
    expect(observed[1]!.manifest.dropped).toEqual([]);
    expect(h.attempts.getByRequestId("core-proposal-before")?.state).toBe("final");
    expect(h.attempts.getByRequestId("core-proposal-after")?.state).toBe("final");
  });

  it("CM03: rejecting a proposal keeps it and the stable prefix hash unchanged; rejected text is never injected", async () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "不应调用" }));
    const baseInput = inquiryFor(h, fake.llm, { text: "基线问题" });
    const baseline = buildCompanionContextV2Request(baseInput, options(h));

    const proposal = okData(h.core.proposeFromCompanion({
      text: "她提议：主人喜欢早上先看日报。",
      category: "preference",
    }));
    const pending = buildCompanionContextV2Request(baseInput, options(h));
    expect(pending.assembled.stablePrefixHash).toBe(baseline.assembled.stablePrefixHash);
    expect(pending.assembled.stablePrefixText).toBe(baseline.assembled.stablePrefixText);
    expect(pending.system).not.toContain(proposal.text);

    const rejected = okData(h.core.rejectProposal(proposal.id, { reason: "尚未确认" }));
    expect(rejected.status).toBe("rejected");
    expect(rejected.version).toBe(2);
    expect(rejected.approvedBy).toBeNull();
    const after = buildCompanionContextV2Request(baseInput, options(h));
    expect(after.assembled.stablePrefixHash).toBe(baseline.assembled.stablePrefixHash);
    expect(after.assembled.stablePrefixText).toBe(baseline.assembled.stablePrefixText);
    expect(after.system).not.toContain(proposal.text);
    expect(after.prompt).not.toContain(proposal.text);
    expect(after.assembled.manifest.stable.pinnedCoreMemory).toEqual([]);
    expect(h.core.effectiveForContext().items).toEqual([]);
    // Pure request builders never touched a model.
    expect(fake.stream).not.toHaveBeenCalled();
  });

  it("CM04: retiring an active entry removes it from every model-facing section and restores the empty-store stable hash", async () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "不应调用" }));
    const baseInput = inquiryFor(h, fake.llm, { text: "退役问题" });
    const emptyHash = buildCompanionContextV2Request(baseInput, options(h)).assembled.stablePrefixHash;

    const entry = okData(h.core.createOwnerEntry({
      text: "临时约定：这周答复只用五行以内。",
      category: "agreement",
    }));
    const active = buildCompanionContextV2Request(baseInput, options(h));
    expect(active.assembled.stablePrefixHash).not.toBe(emptyHash);
    expect(JSON.stringify(stableFrom(active.system).coreMemory)).toContain(entry.text);

    const retired = okData(h.core.retireOwnerEntry(entry.id, { reason: "已到期" }));
    expect(retired.status).toBe("retired");
    expect(retired.version).toBe(2);
    const after = buildCompanionContextV2Request(baseInput, options(h));
    expect(after.assembled.stablePrefixHash).toBe(emptyHash);
    expect(after.assembled.stablePrefixText).toBe(buildCompanionContextV2Request(baseInput, options(h)).assembled.stablePrefixText);
    expect(after.system).not.toContain(entry.text);
    expect(after.system).not.toContain(entry.id);
    expect(after.prompt).not.toContain(entry.text);
    expect(after.assembled.manifest.stable.pinnedCoreMemory).toEqual([]);
    expect(after.assembled.manifest.dropped).toEqual([]);
    expect(h.core.effectiveForContext().items).toEqual([]);
    expect(fake.stream).not.toHaveBeenCalled();
  });

  it("CM05: replacement retires the old active entry atomically; only the new version is pinned and the stable hash changes", async () => {
    const h = openHarness();
    const first = okData(h.core.createOwnerEntry({
      text: "旧规则：所有答复使用正式书面语。",
      category: "preference",
    }));
    const fake = fakeLlm(JSON.stringify({ text: "不应调用" }));
    const input = inquiryFor(h, fake.llm, { text: "替换规则问题" });
    const before = buildCompanionContextV2Request(input, options(h));
    expect(before.assembled.stablePrefixHash).not.toBe("");
    expect(stableFrom(before.system).coreMemory).toEqual([{ id: first.id, version: 1, text: first.text }]);

    const replacement = okData(h.core.createOwnerEntry({
      text: "新规则：答复简洁、口语化，先给结论。",
      category: "preference",
      supersedesId: first.id,
    }));
    expect(replacement.id).not.toBe(first.id);
    expect(replacement.supersedesId).toBe(first.id);
    expect(replacement.status).toBe("active");
    expect(replacement.version).toBe(1);
    expect(h.core.get(first.id)).toMatchObject({ status: "retired", retiredAt: replacement.activatedAt });

    const after = buildCompanionContextV2Request(input, options(h));
    expect(after.assembled.stablePrefixHash).not.toBe(before.assembled.stablePrefixHash);
    expect(stableFrom(after.system).coreMemory).toEqual([
      { id: replacement.id, version: 1, text: replacement.text },
    ]);
    expect(after.system).not.toContain(first.text);
    expect(after.system).not.toContain(first.id);
    expect(after.prompt).not.toContain(replacement.text);
    expect(after.prompt).not.toContain(first.text);
    expect(after.assembled.manifest.stable.pinnedCoreMemory).toEqual([{ id: replacement.id, version: 1 }]);
    expect(h.core.effectiveForContext().items.map((item) => item.id)).toEqual([replacement.id]);
    expect(fake.stream).not.toHaveBeenCalled();
  });

  it("CM06: two active entries keep the store's deterministic category/createdAt/id order in the prefix and manifest across requests", async () => {
    const h = openHarness();
    // Inserted boundary first and agreement second; category ASC puts agreement before boundary.
    const boundary = okData(h.core.createOwnerEntry({
      text: "边界：不主动催促主人回复工作消息。",
      category: "boundary",
    }));
    const agreement = okData(h.core.createOwnerEntry({
      text: "约定：每周一上午同步一次项目进度。",
      category: "agreement",
    }));
    const fake = fakeLlm(JSON.stringify({ text: "不应调用" }));
    const first = buildCompanionContextV2Request(
      inquiryFor(h, fake.llm, { text: "第一个完全不同的问题" }),
      options(h),
    );
    const second = buildCompanionContextV2Request(
      inquiryFor(h, fake.llm, { text: "另一个问题，长度也不同。" }),
      options(h),
    );
    const expected = [
      { id: agreement.id, version: 1, text: agreement.text },
      { id: boundary.id, version: 1, text: boundary.text },
    ];
    expect(stableFrom(first.system).coreMemory).toEqual(expected);
    expect(stableFrom(second.system).coreMemory).toEqual(expected);
    expect(first.assembled.manifest.stable.pinnedCoreMemory).toEqual([
      { id: agreement.id, version: 1 },
      { id: boundary.id, version: 1 },
    ]);
    expect(first.assembled.stablePrefixHash).toBe(second.assembled.stablePrefixHash);
    expect(first.assembled.stablePrefixText).toBe(second.assembled.stablePrefixText);
    expect(JSON.stringify(first.prompt)).not.toContain(boundary.text);
    expect(JSON.stringify(first.prompt)).not.toContain(agreement.text);
    expect(first.assembled.manifest.dropped).toEqual([]);
    expect(fake.stream).not.toHaveBeenCalled();
  });

  it("CM07: pending/withdrawn/rejected mutations and retired history do not perturb the hash for the same active set", async () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "不应调用" }));
    const input = inquiryFor(h, fake.llm, { text: "哈希语义问题" });
    const hashNow = () => buildCompanionContextV2Request(input, options(h)).assembled.stablePrefixHash;
    const emptyHash = hashNow();

    const first = okData(h.core.createOwnerEntry({ text: "将被退役的记忆甲。", category: "preference" }));
    const second = okData(h.core.createOwnerEntry({ text: "继续生效的记忆乙。", category: "owner" }));
    const bothHash = hashNow();

    // Retiring one entry changes the active set; the remaining set's hash matches a pure projection
    // that never knew the retired row.
    okData(h.core.retireOwnerEntry(first.id));
    const secondOnlyHash = hashNow();
    expect(secondOnlyHash).not.toBe(bothHash);
    expect(secondOnlyHash).not.toBe(emptyHash);
    const pureInput = buildCompanionContextV2AssemblyInput(input, {
      selfStore: h.selfStore,
      tokenBudget: budget(),
    });
    const pureProjection = assembleCompanionContext({
      ...pureInput,
      coreMemory: [{ id: second.id, version: second.version, text: second.text, pinned: true }],
    });
    expect(secondOnlyHash).toBe(pureProjection.stablePrefixHash);

    // Pending → withdrawn and pending → rejected never touch the active prefix.
    const toWithdraw = okData(h.core.proposeFromCompanion({ text: "拟撤回的提案。", category: "preference" }));
    expect(hashNow()).toBe(secondOnlyHash);
    okData(h.core.withdrawProposal(toWithdraw.id));
    expect(hashNow()).toBe(secondOnlyHash);
    const toReject = okData(h.core.proposeFromCompanion({ text: "拟驳回的提案。", category: "preference" }));
    expect(hashNow()).toBe(secondOnlyHash);
    okData(h.core.rejectProposal(toReject.id));
    expect(hashNow()).toBe(secondOnlyHash);

    // Retiring the last active row returns exactly to the empty-store stable hash.
    okData(h.core.retireOwnerEntry(second.id));
    expect(hashNow()).toBe(emptyHash);
    expect(h.core.effectiveForContext().items).toEqual([]);
    expect(fake.stream).not.toHaveBeenCalled();
  });

  it("CM08: an empty coreMemoryStore produces the exact same v2 stable prefix, hash, prompt and system bytes as no store at all", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-21T08:00:00.000Z"));
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "空记忆答复。" }));
    const input = inquiryFor(h, fake.llm, { text: "空核心记忆问题" });
    const withEmptyStore = options(h);
    const withoutStore: CompanionContextV2Options = {
      selfStore: h.selfStore,
      tokenBudget: budget(),
    };
    // coreMemory is always [] when the store exists but is empty; absent store keeps legacy [].
    expect(buildCompanionContextV2AssemblyInput(input, withEmptyStore).coreMemory).toEqual([]);
    expect(buildCompanionContextV2AssemblyInput(input, withoutStore).coreMemory).toEqual([]);
    const a = buildCompanionContextV2Request(input, withEmptyStore);
    const b = buildCompanionContextV2Request(input, withoutStore);
    expect(a.assembled.stablePrefixHash).toBe(b.assembled.stablePrefixHash);
    expect(a.assembled.stablePrefixText).toBe(b.assembled.stablePrefixText);
    expect(a.assembled.serialized).toBe(b.assembled.serialized);
    expect(a.prompt).toBe(b.prompt);
    expect(a.system).toBe(b.system);
    expect(a.assembled.budget).toEqual(b.assembled.budget);
    expect(stableFrom(a.system).coreMemory).toEqual([]);
    expect(a.assembled.manifest.stable.pinnedCoreMemory).toEqual([]);

    // Two ordinary HomeService turns with the empty store keep working and never mention core memory.
    const home = homeWith(h, fake.llm);
    const first = await home.ask({ requestId: "core-empty-turn-1", text: "第一问" }, SIGNAL);
    const second = await home.ask({
      requestId: "core-empty-turn-2", text: "第二问", threadId: first.thread.id, previousId: first.assistant.id,
    }, SIGNAL);
    expect(second.thread.id).toBe(first.thread.id);
    expect(fake.calls).toHaveLength(2);
    expect(stableFrom(fake.calls[0]!.system).coreMemory).toEqual([]);
    expect(stableFrom(fake.calls[1]!.system).coreMemory).toEqual([]);
    expect(fake.calls[1]!.prompt.workContext.recentRounds).toHaveLength(1);
    expect(h.store.messages(first.thread.id).map((message) => message.text)).toEqual(["第一问", "空记忆答复。", "第二问", "空记忆答复。"]);
  });

  it("CM09: stablePrefixHash is sensitive to both a pinned item's content and its version token", () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "不应调用" }));
    const input = inquiryFor(h, fake.llm, { text: "版本哈希问题" });
    const base = buildCompanionContextV2AssemblyInput(input, {
      selfStore: h.selfStore,
      tokenBudget: budget(),
    });
    const item = (version: number, text: string): ContextCoreMemoryItem => ({
      id: "cm_fixed_semantic_id", version, text, pinned: true,
    });
    const v1 = assembleCompanionContext({ ...base, coreMemory: [item(1, "同一段核心内容。")] });
    const v2 = assembleCompanionContext({ ...base, coreMemory: [item(2, "同一段核心内容。")] });
    const changed = assembleCompanionContext({ ...base, coreMemory: [item(2, "改过的核心内容。")] });
    expect(new Set([v1.stablePrefixHash, v2.stablePrefixHash, changed.stablePrefixHash]).size).toBe(3);
    expect(v1.manifest.stable.pinnedCoreMemory).toEqual([{ id: "cm_fixed_semantic_id", version: 1 }]);
    expect(v2.manifest.stable.pinnedCoreMemory).toEqual([{ id: "cm_fixed_semantic_id", version: 2 }]);
    expect(v2.stablePrefixText).not.toBe(v1.stablePrefixText);
    expect(changed.stablePrefixText).not.toBe(v2.stablePrefixText);
    expect(v1.workContext.coreMemory).toEqual([]);
    expect(fake.stream).not.toHaveBeenCalled();
  });

  it("CM10: when pinned core pushes the stable prefix over budget, v2 rejects with CONTEXT_BUDGET_UNAVAILABLE before any model call and never silently drops it", async () => {
    const h = openHarness();
    const entry = okData(h.core.createOwnerEntry({
      text: "超预算核心约束：" + "甲".repeat(480),
      category: "boundary",
    }));
    const fake = fakeLlm(JSON.stringify({ text: "不应调用" }));
    const input = inquiryFor(h, fake.llm, { text: "预算问题" });
    const baseline = buildCompanionContextV2Request(input, {
      selfStore: h.selfStore,
      tokenBudget: budget(),
    });
    const cap = baseline.assembled.budget.usedTokens;
    const tightBudget = budget({
      inputWindowTokens: cap,
      outputReserveTokens: 0,
      safetyMarginTokens: 0,
      toolSchemaReserveTokens: 0,
    });
    // Without core memory the same exact window fits (so the core entry is what overflows it).
    const withoutCore = buildCompanionContextV2Request(input, {
      selfStore: h.selfStore,
      tokenBudget: tightBudget,
    });
    expect(withoutCore.assembled.budget.usedTokens).toBe(cap);
    expect(withoutCore.assembled.budget.usableInputTokens).toBe(cap);

    const observed = vi.fn();
    const tightOptions = options(h, { tokenBudget: tightBudget, observe: observed });
    let thrown: unknown;
    try {
      buildCompanionContextV2Request(input, tightOptions);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ContextAssemblerError);
    expect((thrown as ContextAssemblerError).code).toBe("CONTEXT_BUDGET_UNAVAILABLE");
    expect((thrown as Error).message).not.toContain(entry.text);
    expect(observed).not.toHaveBeenCalled();

    // Direct inquiry path: 0 model calls, 0 writes, no partial turn.
    const directError = await rejection(inquireCompanion(inquiryFor(h, fake.llm, {
      text: "预算问题", contextV2: tightOptions,
    })));
    expect(directError).toBeInstanceOf(ContextAssemblerError);
    expect((directError as ContextAssemblerError).code).toBe("CONTEXT_BUDGET_UNAVAILABLE");
    expect(fake.stream).not.toHaveBeenCalled();
    expect(h.store.threads()).toHaveLength(0);
    expect(countRows(h, "sf_companion_messages")).toBe(0);
    expect(countRows(h, "sf_companion_attempts")).toBe(0);

    // HomeService with the real Attempt ledger: pre-send refusal cancels the claimed attempt,
    // marks nothing as sent, records no model run and still makes zero model calls.
    const home = homeWith(h, fake.llm, { tokenBudget: tightBudget });
    const homeError = await rejection(home.ask({ requestId: "core-budget-attempt-1", text: "预算问题" }, SIGNAL));
    expect(homeError).toBeInstanceOf(ContextAssemblerError);
    expect((homeError as ContextAssemblerError).code).toBe("CONTEXT_BUDGET_UNAVAILABLE");
    expect(fake.stream).not.toHaveBeenCalled();
    expect(countRows(h, "sf_companion_messages")).toBe(0);
    expect(countRows(h, "sf_companion_model_runs")).toBe(0);
    expect(countRows(h, "sf_companion_attempts")).toBe(1);
    expect(h.attempts.getByRequestId("core-budget-attempt-1")).toMatchObject({
      state: "cancelled", errorCode: "requested_expired", sentAt: null, assistantMessageId: null,
    });

    // Only an explicit caller budget increase lets the same pinned core through.
    const roomy = homeWith(h, fake.llm, { observe: observed });
    const turn = await roomy.ask({ requestId: "core-budget-roomy-1", text: "预算问题" }, SIGNAL);
    expect(turn.assistant.text).toBe("不应调用");
    expect(fake.calls).toHaveLength(1);
    expect(fake.stream).toHaveBeenCalledTimes(1);
    expect(stableFrom(fake.calls[0]!.system).coreMemory).toEqual([{ id: entry.id, version: 1, text: entry.text }]);
    expect(observed).toHaveBeenCalledTimes(1);
    expect(observed.mock.calls[0]![0].manifest.stable.pinnedCoreMemory).toEqual([{ id: entry.id, version: 1 }]);
  });

  it("CM11: the 6000-char core-memory cap fits an explicit 14848 window with 1024 output + 512 safety reserves, leaving room for protocol and one history pair", () => {
    const h = openHarness();
    const longBudget = budget({
      contextWindowSource: "test-owner-window-14848",
      inputWindowTokens: 14_848,
      outputReserveTokens: 1_024,
      safetyMarginTokens: 512,
      toolSchemaReserveTokens: 0,
    });
    for (let index = 0; index < 12; index += 1) {
      const prefix = `CORE_LONG_${String(index).padStart(2, "0")}_`;
      okData(h.core.createOwnerEntry({
        text: prefix + "甲".repeat(COMPANION_CORE_MEMORY_LIMITS.textMaxChars - prefix.length),
        category: index % 2 === 0 ? "preference" : "agreement",
      }));
    }
    const effective = h.core.effectiveForContext();
    expect(effective.items).toHaveLength(12);
    expect(effective.totalChars).toBe(COMPANION_CORE_MEMORY_LIMITS.maxActiveTextChars);
    expect(effective.totalChars).toBe(6000);

    const history: CompanionMessage[] = [
      {
        id: "core-hist-u", threadId: "core-hist-thread", role: "user", text: "上一轮的问题。",
        createdAt: "2026-12-21T07:00:00.000Z",
      },
      {
        id: "core-hist-a", threadId: "core-hist-thread", role: "assistant", text: "上一轮的回答。",
        createdAt: "2026-12-21T07:00:01.000Z", model: "test/one",
      },
    ];
    const fake = fakeLlm(JSON.stringify({ text: "不应调用" }));
    const observed: AssembledContext[] = [];
    const request = buildCompanionContextV2Request(
      inquiryFor(h, fake.llm, { text: "请概括当前约定。", history, threadId: "core-hist-thread" }),
      options(h, { tokenBudget: longBudget, observe: (assembled) => observed.push(assembled) }),
    );
    const assembled = observed[0]!;
    expect(assembled.stablePrefix.coreMemory).toHaveLength(12);
    expect(assembled.manifest.stable.pinnedCoreMemory).toHaveLength(12);
    expect(assembled.stablePrefix.coreMemory.reduce((sum, item) => sum + item.text.length, 0)).toBe(6000);
    expect(assembled.budget.usableInputTokens).toBe(13_312);
    expect(assembled.budget.usedTokens).toBeLessThanOrEqual(13_312);
    expect(assembled.budget.remainingTokens).toBeGreaterThanOrEqual(0);
    expect(assembled.manifest.includedPairs).toHaveLength(1);
    // Protocol instruction and desktop-safe framing are transported outside the stable prefix.
    expect(request.system.startsWith(assembled.stablePrefixText + "\n\n" + CONTEXT_V2_PROTOCOL_INSTRUCTION)).toBe(true);
    expect(request.prompt).not.toContain("CORE_LONG_00_");
    expect(request.prompt).not.toContain("CORE_LONG_11_");
    // Actual serialized input (system + user prompt), the fixed 1024 output reserve and the 512
    // safety reserve all fit inside the explicitly declared 14848 window.
    expect(request.system.length + request.prompt.length + 1_024 + 512).toBeLessThanOrEqual(14_848);
  });

  it("CM12: a store read failure or an incomplete pinned projection fails closed with a typed context error before any model call or observe callback", async () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "不应调用" }));
    const observed = vi.fn();
    const readSpy = vi.spyOn(h.core, "effectiveForContext").mockImplementation(() => {
      throw new Error("SQLITE_BUSY: secret-storage-path/control.sqlite");
    });
    const failingOptions = options(h, { observe: observed });
    const direct = await rejection(inquireCompanion(inquiryFor(h, fake.llm, {
      text: "读取故障时的问题", contextV2: failingOptions,
    })));
    expect(direct).toBeInstanceOf(CompanionContextV2Error);
    expect((direct as CompanionContextV2Error).code).toBe("CONTEXT_CORE_MEMORY_UNAVAILABLE");
    expect((direct as Error).message).not.toContain("SQLITE_BUSY");
    expect((direct as Error).message).not.toContain("secret-storage-path");
    expect(observed).not.toHaveBeenCalled();
    expect(fake.stream).not.toHaveBeenCalled();
    expect(readSpy).toHaveBeenCalled();
    expect(h.store.threads()).toHaveLength(0);
    expect(countRows(h, "sf_companion_messages")).toBe(0);
    expect(countRows(h, "sf_companion_attempts")).toBe(0);

    // Real Attempt path: the failure happens before markSent; the attempt ends cancelled pre-send.
    const failingHome = homeWith(h, fake.llm, { observe: observed });
    const viaHome = await rejection(failingHome.ask({ requestId: "core-read-fail-1", text: "重试问题" }, SIGNAL));
    expect(viaHome).toBeInstanceOf(CompanionContextV2Error);
    expect((viaHome as CompanionContextV2Error).code).toBe("CONTEXT_CORE_MEMORY_UNAVAILABLE");
    expect(fake.stream).not.toHaveBeenCalled();
    expect(observed).not.toHaveBeenCalled();
    expect(countRows(h, "sf_companion_attempts")).toBe(1);
    expect(countRows(h, "sf_companion_model_runs")).toBe(0);
    expect(countRows(h, "sf_companion_messages")).toBe(0);
    expect(h.attempts.getByRequestId("core-read-fail-1")).toMatchObject({
      state: "cancelled", errorCode: "requested_expired", sentAt: null, assistantMessageId: null,
    });
    readSpy.mockRestore();

    const input = inquiryFor(h, fake.llm, { text: "损坏数据问题" });
    // Malformed store return (no items array) → typed error, not "no memory".
    const malformed = {
      effectiveForContext: () => ({ items: null, totalChars: 0 }),
    } as unknown as CompanionCoreMemoryStore;
    const malformedThrown = thrownBy(() => buildCompanionContextV2Request(input, options(h, {
      coreMemoryStore: malformed, observe: observed,
    })));
    expect(malformedThrown).toBeInstanceOf(CompanionContextV2Error);
    expect((malformedThrown as CompanionContextV2Error).code).toBe("CONTEXT_CORE_MEMORY_UNAVAILABLE");

    // A store row the assembler would otherwise drop as invalid pinned memory must fail closed.
    const corrupt = {
      effectiveForContext: () => ({
        items: [{
          id: "cm_corrupt_control", version: 1, category: "owner", text: "核心\u0000损坏",
          sourceRefs: [], approvedBy: OWNER, activatedAt: "2026-12-21T10:00:00.000Z",
        }],
        totalChars: 5,
      }),
    } as unknown as CompanionCoreMemoryStore;
    const corruptThrown = thrownBy(() => buildCompanionContextV2Request(input, options(h, {
      coreMemoryStore: corrupt, observe: observed,
    })));
    expect(corruptThrown).toBeInstanceOf(CompanionContextV2Error);
    expect((corruptThrown as CompanionContextV2Error).code).toBe("CONTEXT_CORE_MEMORY_UNAVAILABLE");
    expect((corruptThrown as Error).message).not.toContain("损坏");
    expect(observed).not.toHaveBeenCalled();
    expect(fake.stream).not.toHaveBeenCalled();
  });

  it("CM13: legacy Companion records are not promoted to core memory, and pending/retired core rows never reach the model", () => {
    const h = openHarness();
    const record = h.store.saveRecord({ kind: "memory", text: "潮汐 LEGACY_RECORD_MARKER 只是旧的长期记录。" });
    const pending = okData(h.core.proposeFromCompanion({
      text: "PENDING_CORE_MARKER 尚未获得主人批准。",
      category: "preference",
    }));
    const activeThenRetired = okData(h.core.createOwnerEntry({
      text: "RETIRED_CORE_MARKER 已经退役的旧规则。",
      category: "owner",
    }));
    okData(h.core.retireOwnerEntry(activeThenRetired.id));
    const fake = fakeLlm(JSON.stringify({ text: "不应调用" }));
    const request = buildCompanionContextV2Request(
      inquiryFor(h, fake.llm, { text: "潮汐", records: [record] }),
      options(h),
    );
    const stable = stableFrom(request.system);
    expect(stable.coreMemory).toEqual([]);
    expect(request.assembled.manifest.stable.pinnedCoreMemory).toEqual([]);
    expect(request.system).not.toContain("LEGACY_RECORD_MARKER");
    expect(request.system).not.toContain("PENDING_CORE_MARKER");
    expect(request.system).not.toContain("RETIRED_CORE_MARKER");
    expect(request.prompt).not.toContain("PENDING_CORE_MARKER");
    expect(request.prompt).not.toContain("RETIRED_CORE_MARKER");
    // The legacy record can only be evidence in the dynamic user JSON when allowContext is on.
    const dynamic = JSON.parse(request.prompt) as any;
    expect(dynamic.evidence.items).toHaveLength(1);
    expect(dynamic.evidence.items[0].id).toBe(record.id);
    expect(dynamic.evidence.items[0].excerpt).toContain("LEGACY_RECORD_MARKER");
    expect(dynamic.workContext.coreMemory).toEqual([]);
    expect(h.core.effectiveForContext().items).toEqual([]);
    expect(h.core.get(pending.id)?.status).toBe("proposed");
    expect(fake.stream).not.toHaveBeenCalled();
  });

  it("CM14: adapter mapping uses exactly id/version/text/pinned in that order, sets pinned:true for every active item, and preserves active-only store order", () => {
    const h = openHarness();
    const pending = okData(h.core.proposeFromCompanion({ text: "映射测试待审提案。", category: "agreement" }));
    const preference = okData(h.core.createOwnerEntry({ text: "映射测试偏好。", category: "preference" }));
    const boundary = okData(h.core.createOwnerEntry({ text: "映射测试边界。", category: "boundary" }));
    const retired = okData(h.core.createOwnerEntry({ text: "映射测试退役条目。", category: "owner" }));
    okData(h.core.retireOwnerEntry(retired.id));
    const fake = fakeLlm(JSON.stringify({ text: "不应调用" }));
    const assemblyInput = buildCompanionContextV2AssemblyInput(
      inquiryFor(h, fake.llm, { text: "映射测试问题" }),
      options(h),
    );
    const mapped = assemblyInput.coreMemory!;
    expect(mapped).toHaveLength(2);
    for (const item of mapped) {
      expect(Object.keys(item)).toEqual(["id", "version", "text", "pinned"]);
      expect(item.pinned).toBe(true);
    }
    expect(mapped).toEqual([
      { id: boundary.id, version: 1, text: boundary.text, pinned: true },
      { id: preference.id, version: 1, text: preference.text, pinned: true },
    ]);
    expect(mapped.map((item) => item.id)).not.toContain(pending.id);
    expect(mapped.map((item) => item.id)).not.toContain(retired.id);
    expect(h.core.effectiveForContext().items.map((item) => item.id)).toEqual([boundary.id, preference.id]);
  });

  it("CM15: two successive HomeService turns keep an unchanged core memory hash identical while the prior round is added only to the dynamic workContext", async () => {
    const h = openHarness();
    const entry = okData(h.core.createOwnerEntry({
      text: "长期约定：每次汇报先说明是否完成。",
      category: "agreement",
    }));
    const fake = fakeLlm(JSON.stringify({ text: "好的，已记录。" }));
    const observed: AssembledContext[] = [];
    const home = homeWith(h, fake.llm, { observe: (assembled) => observed.push(assembled) });
    const first = await home.ask({ requestId: "core-stable-turn-1", text: "汇报一下进度。" }, SIGNAL);
    expect(first.assistant.text).toBe("好的，已记录。");
    const second = await home.ask({
      requestId: "core-stable-turn-2", text: "继续汇报下一项。",
      threadId: first.thread.id, previousId: first.assistant.id,
    }, SIGNAL);
    expect(second.assistant.text).toBe("好的，已记录。");
    expect(second.thread.id).toBe(first.thread.id);
    expect(fake.calls).toHaveLength(2);
    expect(observed).toHaveLength(2);
    expect(observed[1]!.stablePrefixHash).toBe(observed[0]!.stablePrefixHash);
    expect(observed[1]!.stablePrefixText).toBe(observed[0]!.stablePrefixText);
    expect(observed[1]!.manifest.stable.pinnedCoreMemory).toEqual([{ id: entry.id, version: 1 }]);
    expect(observed[1]!.manifest.includedPairs).toHaveLength(1);
    expect(observed[1]!.workContext.recentRounds).toHaveLength(1);
    expect(stableFrom(fake.calls[0]!.system).coreMemory).toEqual([{ id: entry.id, version: 1, text: entry.text }]);
    expect(stableFrom(fake.calls[1]!.system).coreMemory).toEqual([{ id: entry.id, version: 1, text: entry.text }]);
    expect(fake.calls[0]!.promptRaw).not.toContain(entry.text);
    expect(fake.calls[1]!.promptRaw).not.toContain(entry.text);
    expect(fake.calls[1]!.promptRaw).toContain("汇报一下进度。");
    expect(h.attempts.getByRequestId("core-stable-turn-1")?.state).toBe("final");
    expect(h.attempts.getByRequestId("core-stable-turn-2")?.state).toBe("final");
  });
});
