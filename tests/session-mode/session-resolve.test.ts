// @vitest-environment jsdom
/**
 * Ledger resolution flow (POST /sessions/sync -> GET /sessions -> GET /sessions?unassigned=1)
 * and honest dialog states for blank draft / closed-archived sessions.
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveHostSessionForMode } from "../../src/client/session-mode/resolve.ts";
import { SessionModeDialog } from "../../src/client/session-mode/SessionModeDialog.tsx";

interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly body: string | null;
}

function okResponse(data: unknown): Response {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ ok: true, data, error: null, meta: { ts: "2026-12-31T00:00:00.000Z", durationMs: 1 } }),
  } as unknown as Response;
}

function installFetch(handler: (url: string, method: string) => unknown): RecordedCall[] {
  const calls: RecordedCall[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ url, method, body: typeof init?.body === "string" ? init.body : null });
    return okResponse(await handler(url, method));
  }));
  return calls;
}

function row(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    sessionUid: "su-ordinary-1",
    host: "dsh",
    sessionId: "host-1",
    botId: "bot-1",
    botName: "本机",
    projectId: null,
    projectKey: null,
    streamId: null,
    parentSessionUid: null,
    cwd: "D:\\synthetic-work",
    title: "普通会话",
    status: "active",
    timelineSummary: null,
    openedAt: "2026-12-31T00:00:00.000Z",
    lastSeenAt: null,
    closedAt: null,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("resolveHostSessionForMode — public HTTP ledger flow", () => {
  it("syncs, then matches a project-less session by sessionId from GET /sessions and returns its sessionUid", async () => {
    const calls = installFetch((url) => {
      if (url === "/superfish/api/sessions/sync") return { synced: 1, skippedArchived: 0, skippedSubagentOrBlank: 0 };
      if (url === "/superfish/api/sessions") return [row({ sessionUid: "su-ordinary-1", sessionId: "host-1", projectId: null })];
      throw new Error(`unexpected ${url}`);
    });
    const outcome = await resolveHostSessionForMode("host-1");
    expect(outcome).toEqual({
      kind: "ready",
      session: {
        sessionUid: "su-ordinary-1",
        sessionId: "host-1",
        title: "普通会话",
        cwd: "D:\\synthetic-work",
        status: "active",
        projectId: null,
      },
    });
    expect(calls[0]).toMatchObject({ url: "/superfish/api/sessions/sync", method: "POST", body: "{}" });
    expect(calls[1]).toMatchObject({ url: "/superfish/api/sessions", method: "GET" });
    expect(calls.some((call) => call.url.includes("unassigned=1"))).toBe(false);
  });

  it("falls back to GET /sessions?unassigned=1 when the first 100-row page misses the target", async () => {
    const calls = installFetch((url) => {
      if (url === "/superfish/api/sessions/sync") return { synced: 0, skippedArchived: 0, skippedSubagentOrBlank: 0, skippedUnchanged: 100 };
      if (url === "/superfish/api/sessions") {
        return Array.from({ length: 100 }, (_, index) => row({ sessionUid: `su-page-${index}`, sessionId: `other-${index}` }));
      }
      if (url === "/superfish/api/sessions?unassigned=1") {
        return [row({ sessionUid: "su-fallback-9", sessionId: "host-fallback", title: "第二页会话" })];
      }
      throw new Error(`unexpected ${url}`);
    });
    const outcome = await resolveHostSessionForMode("host-fallback");
    expect(outcome.kind).toBe("ready");
    if (outcome.kind === "ready") {
      expect(outcome.session.sessionUid).toBe("su-fallback-9");
      expect(outcome.session.projectId).toBeNull();
    }
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST /superfish/api/sessions/sync",
      "GET /superfish/api/sessions",
      "GET /superfish/api/sessions?unassigned=1",
    ]);
  });

  it("classifies blank draft shells skipped by sync as blank instead of a generic error", async () => {
    installFetch((url) => {
      if (url === "/superfish/api/sessions/sync") return { synced: 0, skippedArchived: 0, skippedSubagentOrBlank: 1 };
      if (url.startsWith("/superfish/api/sessions")) return [];
      throw new Error(`unexpected ${url}`);
    });
    const outcome = await resolveHostSessionForMode("host-blank");
    expect(outcome.kind).toBe("blank");
    if (outcome.kind === "blank") expect(outcome.message).toContain("尚未开始对话");
  });

  it("classifies closed or archived ledger rows as unavailable", async () => {
    installFetch((url) => {
      if (url === "/superfish/api/sessions/sync") return { synced: 0, skippedArchived: 0, skippedSubagentOrBlank: 0 };
      if (url === "/superfish/api/sessions") return [row({ sessionUid: "su-closed", sessionId: "host-closed", status: "closed" })];
      throw new Error(`unexpected ${url}`);
    });
    const closed = await resolveHostSessionForMode("host-closed");
    expect(closed.kind).toBe("archived");
    if (closed.kind === "archived") expect(closed.message).toContain("已关闭或归档");

    installFetch((url) => {
      if (url === "/superfish/api/sessions/sync") return { synced: 0, skippedArchived: 0, skippedSubagentOrBlank: 0 };
      if (url === "/superfish/api/sessions") return [row({ sessionUid: "su-arch", sessionId: "host-arch", hostArchived: true })];
      throw new Error(`unexpected ${url}`);
    });
    const archived = await resolveHostSessionForMode("host-arch");
    expect(archived.kind).toBe("archived");
  });

  it("reports missing with an explicit retry hint when sync and both list passes do not contain the session", async () => {
    installFetch((url) => {
      if (url === "/superfish/api/sessions/sync") return { synced: 0, skippedArchived: 0, skippedSubagentOrBlank: 0 };
      if (url.startsWith("/superfish/api/sessions")) return [row({ sessionId: "someone-else" })];
      throw new Error(`unexpected ${url}`);
    });
    const outcome = await resolveHostSessionForMode("host-missing");
    expect(outcome.kind).toBe("missing");
    if (outcome.kind === "missing") expect(outcome.message).toContain("暂未在会话台账中找到该会话");
  });
});

describe("SessionModeDialog — blank / archived / missing states", () => {
  it("blank draft shell: shows the honest message, disables save and sends no agent-link or bind request", async () => {
    const calls = installFetch((url) => {
      if (url === "/superfish/api/sessions/sync") return { synced: 0, skippedArchived: 0, skippedSubagentOrBlank: 1 };
      if (url.startsWith("/superfish/api/sessions")) return [];
      throw new Error(`unexpected ${url}`);
    });
    render(createElement(SessionModeDialog, { hostSessionId: "host-blank", displayTitle: "空白草稿", onClose: () => {} }));
    await waitFor(() => expect(screen.getByTestId("sm-resolve-message").textContent).toContain("尚未开始对话"));
    const save = screen.getByTestId("sm-save") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(calls.some((call) => call.url.includes("/agent-links/"))).toBe(false);
    expect(calls.some((call) => call.method === "POST" && call.url.includes("/bind"))).toBe(false);
  });

  it("closed session: shows the honest unavailable message, disables save and sends no bind request", async () => {
    const calls = installFetch((url) => {
      if (url === "/superfish/api/sessions/sync") return { synced: 0, skippedArchived: 0, skippedSubagentOrBlank: 0 };
      if (url === "/superfish/api/sessions") return [row({ sessionUid: "su-closed", sessionId: "host-closed", status: "closed" })];
      if (url.startsWith("/superfish/api/sessions")) return [];
      throw new Error(`unexpected ${url}`);
    });
    render(createElement(SessionModeDialog, { hostSessionId: "host-closed", displayTitle: "已关闭会话", onClose: () => {} }));
    await waitFor(() => expect(screen.getByTestId("sm-resolve-message").textContent).toContain("已关闭或归档"));
    const save = screen.getByTestId("sm-save") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(calls.some((call) => call.url.includes("/agent-links/"))).toBe(false);
    expect(calls.some((call) => call.method === "POST" && call.url.includes("/bind"))).toBe(false);
  });

  it("missing session offers an explicit retry button that re-runs sync + reads", async () => {
    let listCalls = 0;
    const calls = installFetch((url) => {
      if (url === "/superfish/api/sessions/sync") return { synced: 1, skippedArchived: 0, skippedSubagentOrBlank: 0 };
      if (url.startsWith("/superfish/api/sessions")) {
        listCalls += 1;
        return [];
      }
      throw new Error(`unexpected ${url}`);
    });
    render(createElement(SessionModeDialog, { hostSessionId: "host-missing", displayTitle: "未找到会话", onClose: () => {} }));
    await waitFor(() => expect(screen.getByTestId("sm-resolve-message").textContent).toContain("暂未在会话台账中找到该会话"));
    expect(screen.getByTestId("sm-save")).toHaveProperty("disabled", true);
    const syncCallsBefore = calls.filter((call) => call.url === "/superfish/api/sessions/sync").length;
    screen.getByTestId("sm-retry").click();
    await waitFor(() => expect(calls.filter((call) => call.url === "/superfish/api/sessions/sync").length).toBe(syncCallsBefore + 1));
    expect(listCalls).toBeGreaterThanOrEqual(4);
  });
});
