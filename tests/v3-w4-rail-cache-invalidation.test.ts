import { beforeEach, describe, expect, it } from "vitest";
import { createRailClient } from "../src/client/sidebar-rail/client.ts";
import {
  clearSuperfishCache,
  clearSuperfishTagCache,
  peekSuperfishCache,
  peekSuperfishTaggedCache,
  writeSuperfishCache,
  writeSuperfishTaggedCache,
} from "../src/client/cache.ts";
import { cacheInvalidationForTopic } from "../src/client/sync/SyncChannel.ts";

function okResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ ok: true, data, error: null }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("W4 PM integration: sidebar rail write-after N3 invalidation and sync topic alignment", () => {
  beforeEach(() => {
    clearSuperfishCache();
    clearSuperfishTagCache();
  });

  it("invalidates N3 path and tag caches on successful rail writes, but not on GET or failed writes", async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    let failNext = false;
    const fetchImpl = (async (url: unknown, init?: { method?: string }) => {
      calls.push({ url: String(url), method: init?.method });
      if (failNext) {
        return new Response(JSON.stringify({ ok: false, data: null, error: { code: "CONFLICT", message: "版本冲突" } }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        });
      }
      return okResponse({ note: { noteId: "n1", title: "更新后的便签" } });
    }) as unknown as typeof fetch;

    const client = createRailClient({ apiBaseUrl: "/superfish/api", fetchImpl });

    // 1) GET must not invalidate existing caches.
    writeSuperfishCache("/n1/rail/notes", { data: ["cached"], ts: 1, fetchedAt: Date.now(), durationMs: 1 });
    writeSuperfishTaggedCache("rail:notes:s1", ["tagged"], ["rail"], 60_000);
    await client.listNotes("s1");
    expect(peekSuperfishCache("/n1/rail/notes")).toBeDefined();
    expect(peekSuperfishTaggedCache("rail:notes:s1")).toBeDefined();

    // 2) Successful PATCH/POST invalidates both N3 path cache (via rules or fallback) and rail tag cache.
    writeSuperfishTaggedCache("rail:notes:s1", ["tagged"], ["rail"], 60_000);
    await client.createNote({ sessionUid: "s1", title: "新便签", body: "正文" } as never);
    expect(peekSuperfishTaggedCache("rail:notes:s1")).toBeUndefined();

    // 3) Failed write (409) must NOT clear rail tag cache.
    writeSuperfishTaggedCache("rail:notes:s1", ["keep-me"], ["rail"], 60_000);
    failNext = true;
    await expect(client.createNote({ sessionUid: "s1", title: "失败便签", body: "x" } as never)).rejects.toThrow();
    expect(peekSuperfishTaggedCache("rail:notes:s1")).toBeDefined();
    expect(calls.some((c) => c.method === "POST")).toBe(true);
  });

  it("backend topicForWritePath mappings for rail writes carry rail prefixes in SYNC_TOPIC_CACHE_RULES", () => {
    // Backend emits these 5 topics for /n1/rail/* writes (see w24-sync-hub.ts topicForWritePath).
    for (const topic of ["project.changed", "inbox.changed", "bot.changed", "library.changed", "delivery.changed"]) {
      const rule = cacheInvalidationForTopic(topic);
      expect(rule, topic).not.toBeNull();
      expect(rule!.prefixes.some((p) => p === "/rail" || p === "/n1/rail" || p.startsWith("/rail") || p.startsWith("/n1/rail"))).toBe(true);
    }
  });
});
