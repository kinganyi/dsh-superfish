import { afterEach, describe, expect, it, vi } from "vitest";
import {
  invalidateNativeSessionLinkCache,
  loadNativeContextCard,
  NATIVE_SESSION_LINK_CACHE_TTL_MS,
  resetNativeSessionLinkCache,
} from "../src/client/native-slots/sessionLink.ts";

function envelope(data: unknown) {
  return { ok: true, status: 200, json: async () => ({ ok: true, data }), text: async () => JSON.stringify({ ok: true, data }) };
}

afterEach(() => {
  resetNativeSessionLinkCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("W4 M2 FE Y1 — sessionLink 缓存 TTL 与失效清理", () => {
  it("超过 TTL 后重新拉取新上下文（不永不过期）；未过期内命中缓存", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let version = 1;
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      calls += 1;
      const url = String(input);
      if (url.endsWith("/superfish/api/n1/projects")) return envelope([{ id: "p_ttl", name: "TTL 项目" }]);
      if (url.includes("/superfish/api/n1/projects/p_ttl/sessions")) {
        return envelope([{ sessionUid: "sess_ttl", hostSessionId: "host-ttl", name: "TTL 会话" }]);
      }
      if (url.includes("/superfish/api/v3/context-card")) {
        return envelope({
          projectKey: "p_ttl", projectName: "TTL 项目", streamId: "", streamName: "",
          bot: { botId: "b", name: version === 1 ? "旧伙伴" : "新伙伴", sessionUid: "sess_ttl", deviceLabel: "", agentLabel: "", modelLabel: "", status: "idle", currentTaskText: "", runtimeSource: "inherited", runtimeSourceLabel: "", locationHint: "" },
          peers: [],
        });
      }
      return envelope({});
    }));

    const first = await loadNativeContextCard("host-ttl");
    expect(first?.data.bot.name).toBe("旧伙伴");
    const afterFirst = calls;
    await loadNativeContextCard("host-ttl");
    expect(calls).toBe(afterFirst); // cached within TTL
    version = 2;
    now += NATIVE_SESSION_LINK_CACHE_TTL_MS + 1;
    const refreshed = await loadNativeContextCard("host-ttl");
    expect(refreshed?.data.bot.name).toBe("新伙伴");
    expect(calls).toBeGreaterThan(afterFirst);
  });

  it("invalidateNativeSessionLinkCache(hostSessionId) 立即清掉该会话的旧上下文", async () => {
    let calls = 0;
    let name = "甲";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      calls += 1;
      const url = String(input);
      if (url.endsWith("/superfish/api/n1/projects")) return envelope([{ id: "p1", name: "P1" }]);
      if (url.includes("/superfish/api/n1/projects/p1/sessions")) return envelope([{ sessionUid: "s1", hostSessionId: "h1", name: "S1" }]);
      return envelope({
        projectKey: "p1", projectName: "P1", streamId: "", streamName: "",
        bot: { botId: "b", name, sessionUid: "s1", deviceLabel: "", agentLabel: "", modelLabel: "", status: "idle", currentTaskText: "", runtimeSource: "inherited", runtimeSourceLabel: "", locationHint: "" },
        peers: [],
      });
    }));
    await loadNativeContextCard("h1");
    name = "乙";
    invalidateNativeSessionLinkCache("h1");
    const after = await loadNativeContextCard("h1");
    expect(after?.data.bot.name).toBe("乙");
    expect(calls).toBeGreaterThan(0);
    invalidateNativeSessionLinkCache();
  });
});
