// @vitest-environment jsdom
/** Pure change-ledger whitelist normalizer tests (classic companion Home removed in Phase 3). */
import { describe, expect, it } from "vitest";
import {
  filterAttentionChangeViews,
  normalizeCompanionChangePage,
  normalizeCompanionChangeViews,
} from "../src/domain/change-ledger-view.ts";

function attention(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    changeId: "chg_att_fixture_1",
    source: "attention",
    sourceId: "attn_fixture_1",
    kind: "attention_alert",
    title: "待处理的注意力提醒",
    summary: "注意力提醒 · 提醒",
    priority: "normal",
    decisionRequired: false,
    visibility: "owner",
    createdAt: "2026-12-22T03:40:00.000Z",
    updatedAt: "2026-12-22T03:45:00.000Z",
    revision: "open:1",
    openIntent: null,
    ...overrides,
  };
}

function ledgerPage(changes: unknown, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const list = Array.isArray(changes) ? changes : [];
  return {
    generatedAt: "2026-12-22T04:00:00.000Z",
    cursor: "cur_fixture_ledger",
    changes: list,
    total: list.length,
    limit: 50,
    offset: 0,
    hasMore: false,
    warnings: [],
    ...overrides,
  };
}

describe("change-ledger-view — shared browser-safe whitelist normalizer", () => {
  it("rebuilds whitelisted fields, preserves server order, and drops malformed or non-owner items", () => {
    const raw = ledgerPage([
      attention({ changeId: "chg_low", sourceId: "attn_low", title: "低优先", priority: "low", decisionRequired: false }),
      null,
      "junk",
      attention({ changeId: "chg_memory", source: "memory_suggestion", title: "记忆建议" }),
      attention({ changeId: "chg_not_owner", visibility: "member", title: "不可见" }),
      attention({ changeId: "chg_bad_priority", priority: "critical" }),
      attention({ changeId: "chg_bad_decision", decisionRequired: "yes" }),
      attention({ changeId: "chg_bad_time", updatedAt: "not-a-date" }),
      attention({ changeId: "chg_bad_title", title: 42 }),
      attention({ changeId: "chg_bad_summary", summary: { text: "x" } }),
      attention({ changeId: "chg_bad_revision", revision: null }),
      attention({ changeId: "chg_bad_change_id", changeId: "" }),
      {
        ...attention({ changeId: "chg_urgent", title: "紧急", summary: undefined, priority: "urgent", decisionRequired: true }),
        body: "TOPSECRET_EXTRA_BODY", cwd: "C:\\TOPSECRET_CWD", reason: "TOPSECRET_REASON",
        token: "TOPSECRET_TOKEN", nested: { arbitrary: true },
      },
      attention({ changeId: "chg_low", title: "重复ID应丢弃" }),
    ]);

    const views = normalizeCompanionChangePage(raw);
    expect(views.map((view) => view.changeId)).toEqual(["chg_low", "chg_memory", "chg_urgent"]);

    const allowedKeys = new Set([
      "changeId", "source", "sourceId", "kind", "title", "summary", "priority", "decisionRequired",
      "visibility", "createdAt", "updatedAt", "revision", "openIntent",
    ]);
    for (const view of views) {
      for (const key of Object.keys(view)) expect(allowedKeys.has(key)).toBe(true);
    }
    const urgent = views.find((view) => view.changeId === "chg_urgent")!;
    expect(Object.keys(urgent).sort()).toEqual([
      "changeId", "createdAt", "decisionRequired", "kind", "priority", "revision", "source",
      "sourceId", "title", "updatedAt", "visibility",
    ]);
    const serialized = JSON.stringify(views);
    for (const marker of [
      "TOPSECRET_EXTRA_BODY", "TOPSECRET_CWD", "TOPSECRET_REASON", "TOPSECRET_TOKEN",
      "任意字段", "chg_not_owner", "不可见", "重复ID应丢弃", "critical", "not-a-date",
    ]) {
      expect(serialized).not.toContain(marker);
    }

    // openIntent is whitelisted as inert data; unknown/invalid kinds are omitted, never copied raw.
    const intents = normalizeCompanionChangePage(ledgerPage([
      attention({ changeId: "chg_intent_session", openIntent: { kind: "open_session", hostSessionId: "session-ok" } }),
      attention({ changeId: "chg_intent_bad", openIntent: { kind: "open_url", url: "javascript:alert(1)" } }),
      attention({ changeId: "chg_intent_unsafe_id", openIntent: { kind: "open_session", hostSessionId: "bad id<>" } }),
    ]));
    expect(intents[0]!.openIntent).toEqual({ kind: "open_session", hostSessionId: "session-ok" });
    expect(intents[1]!.openIntent).toBeUndefined();
    expect(intents[2]!.openIntent).toBeUndefined();
    expect(JSON.stringify(intents)).not.toContain("javascript:alert");

    // Whole-page malformed payloads fail safe to an empty list, never throw.
    for (const page of [null, undefined, [], "x", 42, {}, { changes: null }, { changes: "nope" }]) {
      expect(normalizeCompanionChangePage(page)).toEqual([]);
    }
    expect(normalizeCompanionChangeViews({})).toEqual([]);
  });

  it("re-cleans title/summary on the client: strips controls/bidi/zero-width, caps at 160/240 code points", () => {
    const views = normalizeCompanionChangePage(ledgerPage([
      attention({
        changeId: "chg_clean",
        title: "  第一行\u0000\u0007\u200b第二行\u202e反向\ufeff  ",
        summary: "摘\u0000要\u2028正文\u200d",
        priority: "high", decisionRequired: true, updatedAt: "2026-12-22T03:59:00.000Z",
      }),
      attention({ changeId: "chg_cap", title: `\n ${"标".repeat(200)}`, summary: "述".repeat(300) }),
      attention({ changeId: "chg_empty_title", title: "\u0000\u200b \n" }),
    ]));
    expect(views.map((view) => view.changeId)).toEqual(["chg_clean", "chg_cap"]);
    expect(views[0]!.title).toBe("第一行 第二行 反向");
    expect(views[0]!.summary).toBe("摘 要 正文");
    expect(views[0]!.updatedAt).toBe("2026-12-22T03:59:00.000Z");
    expect(Object.keys(views[0]!).includes("openIntent")).toBe(false);

    const capped = views[1]!;
    expect(Array.from(capped.title)).toHaveLength(160);
    expect(capped.title.endsWith("…")).toBe(true);
    expect(Array.from(capped.summary!)).toHaveLength(240);
    expect(capped.summary!.endsWith("…")).toBe(true);
    expect(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]/.test(
      capped.title + capped.summary,
    )).toBe(false);
  });

  it("filterAttentionChangeViews keeps only owner attention entries in original order", () => {
    const views = normalizeCompanionChangePage(ledgerPage([
      attention({ changeId: "chg_att_b", title: "B", priority: "low" }),
      attention({ changeId: "chg_mem", source: "memory_suggestion", title: "M" }),
      attention({ changeId: "chg_att_a", title: "A", priority: "urgent" }),
      attention({ changeId: "chg_ses", source: "session_alert", title: "S" }),
    ]));
    const filtered = filterAttentionChangeViews(views);
    expect(filtered.map((view) => view.changeId)).toEqual(["chg_att_b", "chg_att_a"]);
    expect(Object.isFrozen(filtered)).toBe(true);
    // Direct runtime defense: non-owner or non-attention objects are rejected even if forged.
    const forged = [
      { changeId: "x", source: "attention", visibility: "member" },
      { changeId: "y", source: "memory_suggestion", visibility: "owner" },
    ];
    expect(filterAttentionChangeViews(forged as never)).toEqual([]);
  });
});
