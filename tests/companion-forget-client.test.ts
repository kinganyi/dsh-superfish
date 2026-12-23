/**
 * Phase II P2 client contract — `personal.forget` parses both the legacy boolean and the new
 * V2 propagation report (and keeps a partial error report as detailData).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { personal, type CompanionForgetReport } from "../src/client/companion/client.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function envelope(data: unknown, ok = true, error: unknown = null) {
  return { ok, data, error, meta: { ts: "2026-12-22T00:00:00.000Z", durationMs: 1 } };
}

function mockFetch(body: unknown, status = 200) {
  const fn = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

const REPORT: CompanionForgetReport = {
  recordId: "cr_client_1", kind: "memory", deleted: true,
  retiredCoreMemoryIds: ["cm_1", "cm_2"], rejectedCoreMemoryProposalIds: ["cm_p1"],
  invalidatedThreads: [{ threadId: "ct_1", summaryId: "cts_1", version: 2 }],
  warnings: [], partial: false,
};

describe("personal.forget client parsing", () => {
  it("FC01 POSTs {id} to /superfish/api/companion/forget and accepts legacy boolean true/false", async () => {
    const fn = mockFetch(envelope(true));
    const first = await personal.forget("cr_legacy_1");
    expect(first).toMatchObject({ ok: true, data: true });
    expect(fn).toHaveBeenCalledTimes(1);
    const [url, init] = fn.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("/superfish/api/companion/forget");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ id: "cr_legacy_1" });
    expect(init.cache).toBe("no-store");

    const fnFalse = mockFetch(envelope(false));
    const second = await personal.forget("cr_legacy_1");
    expect(second).toMatchObject({ ok: true, data: false });
    expect(fnFalse).toHaveBeenCalledTimes(1);
  });

  it("FC02 accepts the V2 report verbatim without dropping ids/counters", async () => {
    mockFetch(envelope(REPORT));
    const res = await personal.forget("cr_client_1");
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("expected ok");
    expect(res.data).toEqual(REPORT);
  });

  it("FC03 keeps a non-ok partial report in detailData and preserves the safe error code/message", async () => {
    const partial: CompanionForgetReport = {
      ...REPORT, deleted: false, retiredCoreMemoryIds: ["cm_1"], invalidatedThreads: [], partial: true,
    };
    mockFetch(envelope(partial, false, { code: "FORGET_THREAD_SUMMARY_FAILED", message: "相关对话摘要未能失效，记录未删除。" }), 409);
    const res = await personal.forget("cr_client_1");
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.code).toBe("FORGET_THREAD_SUMMARY_FAILED");
    expect(res.message).toBe("相关对话摘要未能失效，记录未删除。");
    expect(res.detailData).toEqual(partial);

    mockFetch(envelope(null, false, { code: "FORGET_NOT_FOUND", message: "记录不存在或已被删除。" }), 404);
    const missing = await personal.forget("cr_client_1");
    expect(missing).toMatchObject({ ok: false, code: "FORGET_NOT_FOUND" });
    expect("detailData" in missing).toBe(false);
  });
});
