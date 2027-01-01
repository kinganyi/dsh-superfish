/**
 * Agent Link query encoding contract (pure client, stubbed transport).
 *
 * Locks the request paths built by `getLinkBinding` and `getLinkCatalog`: the transport receives
 * the exact path string, the parameter order stays deviceId then sessionUid, and every value is
 * recoverable through URLSearchParams. No real desktop, chat, account or network is involved.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockState = vi.hoisted(() => ({
  calls: [] as Array<{ readonly path: string; readonly init: unknown }>,
}));

vi.mock("../src/client/api.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/client/api.ts")>();
  return {
    ...actual,
    fetchSuperfish: vi.fn(async (path: string, init?: unknown) => {
      mockState.calls.push({ path, init });
      return { ok: true, data: {}, durationMs: 1, ts: "2026-12-28T00:00:00.000Z" };
    }),
  };
});

import { getLinkBinding, getLinkCatalog } from "../src/client/agent-link/api.ts";

beforeEach(() => {
  mockState.calls.length = 0;
});

function lastPath(): string {
  const call = mockState.calls.at(-1);
  if (!call) throw new Error("expected a fetchSuperfish call");
  return call.path;
}

function queryOf(path: string): { readonly raw: string; readonly params: URLSearchParams } {
  const mark = path.indexOf("?");
  if (mark < 0) throw new Error(`expected a query string in ${path}`);
  const raw = path.slice(mark + 1);
  return { raw, params: new URLSearchParams(raw) };
}

describe("getLinkBinding query encoding", () => {
  it("keeps the binding path prefix and round-trips a normal id", async () => {
    const result = await getLinkBinding("sess_01:abc");
    expect(result.ok).toBe(true);

    const path = lastPath();
    expect(path.startsWith("/agent-links/binding?sessionUid=sess_01")).toBe(true);

    const { params } = queryOf(path);
    expect(params.get("sessionUid")).toBe("sess_01:abc");
    expect([...params.keys()]).toEqual(["sessionUid"]);
  });

  it.each([
    ["chinese", "会话-甲"],
    ["space", "会话 带 空格"],
    ["special", "sess&x=1?y=2/z+3%20#frag"],
  ])("round-trips a %s value through URLSearchParams", async (_label, input) => {
    await getLinkBinding(input);

    const path = lastPath();
    expect(path.startsWith("/agent-links/binding?sessionUid=")).toBe(true);

    const { raw, params } = queryOf(path);
    expect(raw).not.toBe("");
    expect(params.get("sessionUid")).toBe(input);
    expect([...params.keys()]).toEqual(["sessionUid"]);
  });
});

describe("getLinkCatalog query encoding", () => {
  it("includes deviceId and sessionUid with exact parsed values and stable order", async () => {
    await getLinkCatalog({ deviceId: "local", sessionUid: "sess_02" });

    const path = lastPath();
    expect(path.startsWith("/agent-links/catalog?")).toBe(true);

    const { raw, params } = queryOf(path);
    expect(raw).toContain("deviceId=local");
    expect(raw).toContain("sessionUid=sess_02");
    expect(params.get("deviceId")).toBe("local");
    expect(params.get("sessionUid")).toBe("sess_02");
    expect([...params.keys()]).toEqual(["deviceId", "sessionUid"]);
    expect(raw.indexOf("deviceId=local")).toBeLessThan(raw.indexOf("sessionUid=sess_02"));
  });

  it("round-trips a special-character sessionUid alongside deviceId", async () => {
    const sessionUid = "会话 02&x=y/z%20";
    await getLinkCatalog({ deviceId: "dev 2", sessionUid });

    const { params } = queryOf(lastPath());
    expect(params.get("deviceId")).toBe("dev 2");
    expect(params.get("sessionUid")).toBe(sessionUid);
    expect([...params.keys()]).toEqual(["deviceId", "sessionUid"]);
  });

  it("omits the sessionUid key when sessionUid is omitted", async () => {
    await getLinkCatalog({ deviceId: "local" });

    const { params } = queryOf(lastPath());
    expect(params.get("deviceId")).toBe("local");
    expect(params.has("sessionUid")).toBe(false);
    expect([...params.keys()]).toEqual(["deviceId"]);
  });

  it("omits a blank sessionUid and still defaults deviceId to local", async () => {
    await getLinkCatalog({ sessionUid: "   " });

    const { params } = queryOf(lastPath());
    expect(params.get("deviceId")).toBe("local");
    expect(params.has("sessionUid")).toBe(false);
    expect([...params.keys()]).toEqual(["deviceId"]);
  });
});
