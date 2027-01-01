/**
 * Phase 1 dedup regression: SD-06/SD-07 code-point-safe snippet/truncation, SD-08 sidebar-rail
 * error redaction reuse, SD-12 dead colour module removal, AH-02 memory projection reuse,
 * AH-10 DSH assistant dialogue projection.
 */
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import type { EngineForPanel } from "../src/domain/engine.ts";
import type { MemoryEntryView } from "../src/domain/vault-push.ts";
import { N1KnowledgeService } from "../src/app/knowledge/n1-knowledge-service.ts";
import {
  countCodePoints,
  hasLoneSurrogate,
  makeSnippet,
  makeSnippetCodePointSafe,
  truncateCodePointsWithEllipsis,
} from "../src/domain/text-codepoint.ts";
import { makeSnippet as makeSnippetFromSearch } from "../src/domain/search-provenance.ts";
import { normalizeCompanionChangeViews } from "../src/domain/change-ledger-view.ts";
import {
  redactErrorTextForDisplay,
  redactPresenceText,
} from "../src/domain/presence-redact.ts";
import { sanitizeRailErrorText } from "../src/app/sidebar-rail/rail-common.ts";
import {
  extractDshLiveEvent,
  type DshEventLike,
  type DshSessionMetaLike,
} from "../src/app/adapters/dsh-adapter.ts";

const TS = "2026-12-30T01:00:00.000Z";

describe("SD-06/SD-07 code-point safe snippet and truncation", () => {
  it("never splits a surrogate pair when makeSnippet cuts at an odd code-unit budget", () => {
    const pairs = "😀😀😀";
    expect(pairs.length).toBe(6);
    // The old raw slice(0, 3) produced a lone high surrogate; the new cut steps back one unit.
    const oldUnsafe = `${pairs.slice(0, 3)}…`;
    expect(hasLoneSurrogate(oldUnsafe)).toBe(true);
    const snippet = makeSnippet(pairs, 3);
    expect(snippet).toBe("😀…");
    expect(hasLoneSurrogate(snippet)).toBe(false);
    // search-provenance re-exports the same authoritative implementation; alias resolves identically.
    expect(makeSnippetFromSearch(pairs, 3)).toBe(snippet);
    expect(makeSnippetCodePointSafe(pairs, 3)).toBe(snippet);
  });

  it("keeps whitespace collapsing, untruncated pass-through and the ellipsis rule", () => {
    expect(makeSnippet("  a \n\t b  ", 180)).toBe("a b");
    expect(makeSnippet("abc", 3)).toBe("abc");
    expect(makeSnippet("abcd", 3)).toBe("abc…");
    expect(makeSnippet("😀".repeat(5), 4)).toBe("😀😀…");
    expect(hasLoneSurrogate(makeSnippet("x" + "😀".repeat(10), 4))).toBe(false);
    expect(makeSnippet("😀".repeat(5), 4).length).toBeLessThanOrEqual(5);
  });

  it("truncateCodePointsWithEllipsis matches the legacy code-point semantics for both ledgers", () => {
    expect(truncateCodePointsWithEllipsis("abc", 3)).toBe("abc");
    expect(truncateCodePointsWithEllipsis("abcd", 3)).toBe("ab…");
    expect(truncateCodePointsWithEllipsis("😀😀😀", 3)).toBe("😀😀😀");
    expect(truncateCodePointsWithEllipsis("😀😀😀", 2)).toBe("😀…");
    expect(truncateCodePointsWithEllipsis("a" + "😀".repeat(5), 4)).toBe("a😀😀…");
    expect(hasLoneSurrogate(truncateCodePointsWithEllipsis("😀😀😀", 2))).toBe(false);
  });

  it("change-ledger-view caps 160/240 code points without producing lone surrogates", () => {
    const raw = {
      changeId: "chg_emoji_1",
      source: "attention",
      sourceId: "att_emoji_1",
      kind: "attention_alert",
      title: "😀".repeat(161),
      summary: `s${"😀".repeat(240)}`,
      priority: "normal",
      decisionRequired: false,
      visibility: "owner",
      createdAt: "2026-12-22T03:40:00.000Z",
      updatedAt: "2026-12-22T03:45:00.000Z",
      revision: "open:1",
    };
    const views = normalizeCompanionChangeViews([raw]);
    expect(views).toHaveLength(1);
    const view = views[0]!;
    expect(view.title).toBe(`${"😀".repeat(159)}…`);
    expect(view.summary).toBe(`s${"😀".repeat(238)}…`);
    expect(countCodePoints(view.title)).toBe(160);
    expect(countCodePoints(view.summary!)).toBe(240);
    expect(hasLoneSurrogate(view.title)).toBe(false);
    expect(hasLoneSurrogate(view.summary!)).toBe(false);
  });
});

describe("SD-08 shared error redaction (presence-redact + sidebar rail)", () => {
  it("rail keeps its existing placeholders while reusing the domain rules", () => {
    const win = sanitizeRailErrorText("write failed: C:\\Users\\alice\\secret.txt");
    expect(win).toContain("〔路径已省略〕");
    expect(win).not.toContain("alice");
    expect(win).not.toContain("secret.txt");

    const posix = sanitizeRailErrorText("open /home/alice/private.txt failed");
    expect(posix).toContain("〔路径已省略〕");
    expect(posix).not.toContain("alice");

    const url = sanitizeRailErrorText(
      "GET https://api.example.test/v1/items?sig=abc123&key=zzz999 failed",
    );
    expect(url).toContain("〔参数已脱敏〕");
    expect(url).not.toContain("abc123");
    expect(url).not.toContain("zzz999");
    expect(url).toContain("api.example.test");

    const credential = sanitizeRailErrorText("token=abc123456 failed");
    expect(credential).toContain("〔已脱敏:token_env〕");
    expect(credential).not.toContain("abc123456");

    expect(sanitizeRailErrorText(posix)).toBe(posix);
    expect(sanitizeRailErrorText("x".repeat(300))).toBe(`${"x".repeat(240)}…`);
    expect(sanitizeRailErrorText(new Error("Bearer sk-xxxxxxxxxxxx failed"))).not.toContain("sk-xxxxxxxxxxxx");
  });

  it("presence defaults redact credentials, paths and secret URL params idempotently", () => {
    const text = redactPresenceText("路径 C:\\secret\\a.txt 与 sk-xxxxxxxxxxxx");
    expect(text).toContain("[路径已隐藏]");
    expect(text).toContain("[已隐藏]");
    expect(text).not.toContain("secret");
    expect(text).not.toContain("sk-xxxxxxxxxxxx");
    expect(redactPresenceText(text)).toBe(text);

    const url = redactPresenceText("open https://svc.example/cb?sig=abc123 done");
    expect(url).toContain("[参数已隐藏]");
    expect(url).not.toContain("abc123");

    expect(redactErrorTextForDisplay("C:\\secret\\a.txt", { pathPlaceholder: "〔P〕" })).toBe("〔P〕");
    expect(
      redactErrorTextForDisplay("token=abc123456", {
        credentialPlaceholder: "〔C〕",
        keepCredentialRuleMarkers: false,
      }),
    ).toBe("〔C〕");
    expect(
      redactErrorTextForDisplay("token=abc123456", { keepCredentialRuleMarkers: true }),
    ).toBe("〔已脱敏:token_env〕");
  });
});

describe("SD-12 colourMath dead code removed", () => {
  it("no longer ships src/client/atelier/colorMath.ts", () => {
    expect(existsSync(new URL("../src/client/atelier/colorMath.ts", import.meta.url))).toBe(false);
  });
});

describe("AH-02 memory detail and list share one projection", () => {
  function ok<T>(data: T) {
    return { ok: true as const, data, effects: [] };
  }

  it("compares every field and never adds a getMemoryDetail call on the list path", async () => {
    const memoryView: MemoryEntryView = {
      entryId: "mem-1",
      scopeKind: "project",
      scopeId: "p-1",
      scopeDisplayName: "项目一",
      kind: "lesson",
      title: "教训标题",
      body: "正文 😀",
      tags: ["t1", "t2"],
      sourceRefs: [
        { kind: "vault_doc", id: "doc-1" },
        { kind: "memory", id: "mem-0" },
        { kind: "session", id: "sess-1" },
        { kind: "other", id: "x-1" },
      ],
      trust: "verified",
      visibility: "private",
      aiVisible: true,
      status: "active",
      supersedesEntryId: "mem-old",
      contentHash: "hash-1",
      confidence: 0.9,
      decayClass: "stable",
      createdByKind: "human",
      createdById: "human:owner",
      createdAt: TS,
      updatedAt: TS,
      accessCount: 3,
      utility: { uses: 2, successes: 1, failures: 1, failureStreak: 0 },
    };
    let detailCalls = 0;
    const engine = {
      listVaultImportBatches: () => ok([]),
      listVaultDocs: () => ok([]),
      listMemories: () => ok([memoryView]),
      listFunctions: () => ok([]),
      getMemoryDetail: (id: string) => {
        detailCalls += 1;
        return id === "mem-1"
          ? ok(memoryView)
          : { ok: false as const, code: "MEMORY_NOT_FOUND", message: "Memory not found", effects: [] };
      },
    } as unknown as EngineForPanel;
    const db = openSqlite(":memory:");
    try {
      const service = new N1KnowledgeService(engine, db);
      const detail = await service.getReaderItem("mem:mem-1");
      expect(detailCalls).toBe(1);

      const items = await service.listReaderItems({ side: "memory" });
      const listed = items.find((item) => item.id === "mem:mem-1");
      expect(listed).toBeDefined();
      expect(detailCalls).toBe(1);
      await service.listReaderItems({ side: "memory" });
      expect(detailCalls).toBe(1);

      expect(listed).toEqual(detail);
      expect(detail).toEqual({
        id: "mem:mem-1",
        side: "memory",
        title: "教训标题",
        category: "教训",
        versionLabel: "现行",
        directory: "项目一",
        bodyMarkdown: "正文 😀",
        relatedIds: ["doc:doc-1", "mem:mem-0", "session:sess-1", "other:x-1"],
        relatedTitles: [],
        tags: ["t1", "t2", "教训"],
        sourceFilePath: "doc-1",
        sourceSessionId: "sess-1",
        sourceSessionTitle: null,
        provenanceText: "记录包含真实来源引用",
        updatedAt: TS,
        aiVisible: true,
        status: "active",
        scopeId: "p-1",
        scopeKind: "project",
        canEdit: false,
        accessCount: 3,
        utility: { uses: 2, successes: 1, failures: 1, failureStreak: 0 },
        supersedesEntryId: "mem-old",
      });

      await expect(service.getReaderItem("mem:missing")).rejects.toMatchObject({
        code: "MEMORY_NOT_FOUND",
        status: 404,
      });
    } finally {
      try { db.close(); } catch { /* already closed */ }
    }
  });
});

describe("AH-10 DSH assistant dialogue projection", () => {
  const meta: DshSessionMetaLike = { sessionId: "sess-1", origin: "main", inheritedEventCount: 0 };
  const mixedContent: unknown[] = [
    "   ",
    "  字符串一  ",
    "",
    { type: "text", text: "  文本二  " },
    { type: "output_text", content: "输出三" },
    { type: "text", text: "   " },
    { type: "reasoning", text: "思考不应出现" },
    { type: "tool-call", callId: "call-1", name: "read_file", arguments: { path: "x" } },
    { type: "text", text: "文本四" },
  ];
  const event: DshEventLike = {
    type: "assistant/message",
    seq: 7,
    surfaceOp: { op: "append" },
    timestamp: TS,
    id: "msg-1",
    turn: 2,
    step: 3,
    data: { content: mixedContent },
  };

  it("projects mixed blocks with contiguous part indices, tool/reasoning switches and identity fields", () => {
    const dialogueSeqs = new Set<number>();
    const res = extractDshLiveEvent(meta, event, { dialogueSeqs });
    expect(res.skippedReason).toBeNull();
    expect(res.segments.map((seg) => [seg.part, seg.text, seg.recordKind, seg.sourceKind])).toEqual([
      [0, "字符串一", "dialogue", "assistant"],
      [1, "文本二", "dialogue", "assistant"],
      [2, "输出三", "dialogue", "assistant"],
      [3, "文本四", "dialogue", "assistant"],
    ]);
    expect(res.segments.map((seg) => seg.part)).toEqual([0, 1, 2, 3]);
    expect(res.segments.every((seg) => (
      seg.host === "dsh"
      && seg.sessionId === "sess-1"
      && seg.loc === "seq=7"
      && seg.role === "assistant"
      && seg.msgId === "msg-1"
      && seg.turn === 2
      && seg.step === 3
      && seg.occurredAt === TS
      && seg.shadowed === false
      && seg.ingestMode === "live"
    ))).toBe(true);
    expect([...dialogueSeqs]).toEqual([7]);
    expect(res.segments.some((seg) => seg.text === "思考不应出现")).toBe(false);
  });

  it("keeps the reasoning switch independent and orders reasoning before later text", () => {
    const res = extractDshLiveEvent(meta, event, { includeReasoning: true });
    expect(res.segments.map((seg) => [seg.part, seg.text, seg.recordKind, seg.sourceKind])).toEqual([
      [0, "字符串一", "dialogue", "assistant"],
      [1, "文本二", "dialogue", "assistant"],
      [2, "输出三", "dialogue", "assistant"],
      [3, "思考不应出现", "reasoning", "reasoning"],
      [4, "文本四", "dialogue", "assistant"],
    ]);
    expect(res.segments.every((seg) => seg.ingestMode === "live" && seg.loc === "seq=7")).toBe(true);
  });

  it("supports top-level string content and nested message.content with the same segment shape", () => {
    const stringEvent: DshEventLike = {
      type: "assistant/message",
      seq: 9,
      surfaceOp: { op: "append" },
      timestamp: TS,
      id: "msg-str",
      data: { content: "  只有字符串  " },
    };
    const seqs = new Set<number>();
    const strRes = extractDshLiveEvent(meta, stringEvent, { dialogueSeqs: seqs });
    expect(strRes.segments).toHaveLength(1);
    expect(strRes.segments[0]).toMatchObject({
      part: 0,
      text: "只有字符串",
      role: "assistant",
      recordKind: "dialogue",
      sourceKind: "assistant",
      loc: "seq=9",
      msgId: "msg-str",
      ingestMode: "live",
    });
    expect([...seqs]).toEqual([9]);

    const nestedEvent: DshEventLike = {
      type: "assistant/message",
      seq: 10,
      surfaceOp: { op: "append" },
      timestamp: TS,
      data: {
        turn: 4,
        step: 5,
        message: { id: "msg-nested", content: [{ type: "text", text: "嵌套文本" }] },
      },
    };
    const nestedRes = extractDshLiveEvent(meta, nestedEvent, {});
    expect(nestedRes.segments).toHaveLength(1);
    expect(nestedRes.segments[0]).toMatchObject({
      part: 0,
      text: "嵌套文本",
      role: "assistant",
      recordKind: "dialogue",
      sourceKind: "assistant",
      turn: 4,
      step: 5,
      loc: "seq=10",
      ingestMode: "live",
    });

    const emptyRes = extractDshLiveEvent(meta, {
      type: "assistant/message",
      seq: 11,
      surfaceOp: { op: "append" },
      timestamp: TS,
      data: { content: ["   ", { type: "text", text: " " }] },
    }, {});
    expect(emptyRes.segments).toEqual([]);
    expect(emptyRes.skippedReason).toBe("no_extractable_assistant_blocks");
  });
});
