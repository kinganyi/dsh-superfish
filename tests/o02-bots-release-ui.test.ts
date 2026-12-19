// @vitest-environment jsdom
/**
 * O-02 Bots console DOM regression: “释放编辑权限” must call the truthful
 * `/writer/release` endpoint with the real active holder's sessionUid. It must
 * not fabricate a `panel-released-*` session or call `/writer/takeover`.
 * After the release the refreshed BOT shows no active writer and the release
 * action is disabled.
 */
import { act, cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BotsFunctionsPage } from "../src/client/pages/BotsFunctionsPage.tsx";
import { FeedbackLayer } from "../src/client/components/Feedback.tsx";
import { clearSuperfishCache } from "../src/client/cache.ts";
import type { BotDetailDto, SessionDto } from "../src/client/api.ts";

// Mounting the full Bots workbench in jsdom is heavy on cold Windows runs.
configure({ asyncUtilTimeout: 10_000 });

interface FakeFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}

function jsonResponse(data: unknown, status = 200): FakeFetchResponse {
  const ok = status >= 200 && status < 300;
  return {
    ok,
    status,
    text: async () => JSON.stringify({
      ok,
      data: ok ? data : null,
      error: ok ? null : { code: "TEST_FAILURE", message: "stub failure" },
      meta: { ts: new Date().toISOString(), durationMs: 1 },
    }),
  };
}

const BOT_ID = "bot-o02-release";
const HOLDER = "sess-real-holder-1";
const OTHER = "sess-real-2";
const NOW = "2026-12-19T00:00:00.000Z";

function makeBot(active: boolean): BotDetailDto {
  return {
    botId: BOT_ID,
    name: "O-02 释放回归",
    isFlagship: false,
    status: "active",
    roleKey: null,
    scopeKind: "org",
    scopeId: "org:default",
    personaRef: null,
    memoryScope: null,
    activeVersion: 1,
    avoidFrozen: false,
    avoidFrozenAt: null,
    avoidFrozenBy: null,
    owner: "owner",
    createdAt: NOW,
    currentVersion: {
      versionId: "bv-o02-1",
      botId: BOT_ID,
      version: 1,
      promptDocId: null,
      promptText: "",
      whenText: "用于验证真实释放编辑权限",
      expectedText: "",
      avoidText: "",
      avoidFrozen: false,
      createdBy: "owner",
      createdAt: NOW,
    },
    activeWriter: active
      ? {
          writerId: "writer-o02-1",
          botId: BOT_ID,
          sessionUid: HOLDER,
          hostSessionId: "host-1",
          status: "active",
          acquiredAt: NOW,
          expiresAt: "2026-12-19T01:00:00.000Z",
        }
      : null,
    mountedFunctions: [],
  } as BotDetailDto;
}

function makeSession(sessionUid: string, sessionId: string, title: string): SessionDto {
  return {
    sessionUid,
    host: "dsh",
    sessionId,
    botId: BOT_ID,
    botName: "O-02 释放回归",
    projectId: null,
    projectKey: null,
    streamId: null,
    parentSessionUid: null,
    cwd: null,
    title,
    status: "active",
    timelineSummary: null,
    openedAt: NOW,
    lastSeenAt: NOW,
    closedAt: null,
  };
}

class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
class StubIntersectionObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): [] {
    return [];
  }
}

let originalRect: typeof Element.prototype.getBoundingClientRect | null = null;

beforeAll(() => {
  originalRect = Element.prototype.getBoundingClientRect;
});

beforeEach(() => {
  clearSuperfishCache();
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.ResizeObserver = StubResizeObserver;
  globals.IntersectionObserver = StubIntersectionObserver;
  // jsdom has no layout: give the confirm popover and dialog a real viewport.
  Element.prototype.getBoundingClientRect = function fakeRect(this: Element): DOMRect {
    const isRoot = this === document.documentElement;
    const left = isRoot ? 0 : 120;
    const top = isRoot ? 0 : 120;
    const width = isRoot ? window.innerWidth : 80;
    const height = isRoot ? window.innerHeight : 22;
    return {
      x: left, y: top, left, top, width, height,
      right: left + width, bottom: top + height,
      toJSON() { return {}; },
    } as DOMRect;
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  if (originalRect) Element.prototype.getBoundingClientRect = originalRect;
});

describe("O-02 BotsFunctionsPage writer release UI", () => {
  it("点击「释放编辑权限 → 确认释放」走真实 /writer/release，携带真实持有者；不调用 takeover；刷新后锁定解除", async () => {
    let released = false;
    const calls: Array<{ url: string; method: string; body: Record<string, unknown> | undefined }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = String(init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
      calls.push({ url, method, body });
      if (method === "GET" && url === "/superfish/api/bots") return jsonResponse([makeBot(!released)]);
      if (method === "GET" && url === "/superfish/api/functions") return jsonResponse([]);
      if (method === "GET" && url === `/superfish/api/bots/${BOT_ID}/sessions`) return jsonResponse([]);
      if (method === "GET" && url === `/superfish/api/bots/${BOT_ID}/memories?limit=50`) return jsonResponse([]);
      if (method === "GET" && url === "/superfish/api/sessions") {
        return jsonResponse([
          makeSession(HOLDER, "host-1", "原编辑会话"),
          makeSession(OTHER, "host-2", "值班会话"),
        ]);
      }
      if (method === "POST" && url === `/superfish/api/bots/${BOT_ID}/writer/release`) {
        released = true;
        return jsonResponse({
          writerId: "writer-o02-1",
          botId: BOT_ID,
          sessionUid: HOLDER,
          hostSessionId: "host-1",
          status: "transferred_out",
          acquiredAt: NOW,
          expiresAt: null,
          releasedAt: new Date().toISOString(),
          releaseReason: body?.reason,
        });
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    // App.tsx wraps the workspace in FeedbackLayer; toasts portal into its stack.
    render(createElement(FeedbackLayer, null, createElement(BotsFunctionsPage, { isActive: true })));
    const editButton = await screen.findByRole("button", { name: "编辑权限" });
    fireEvent.click(editButton);
    await act(async () => { await Promise.resolve(); });

    await screen.findByRole("dialog", { name: "编辑权限" });
    const releaseTrigger = screen.getByRole("button", { name: "释放编辑权限" });
    expect((releaseTrigger as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(releaseTrigger);
    await act(async () => { await Promise.resolve(); });

    // The two-step confirm lives inside a native `popover="manual"` span; jsdom does
    // not apply the top-layer open state, so include hidden nodes for this lookup.
    const confirm = await screen.findByRole("button", { name: "确认释放", hidden: true });
    fireEvent.click(confirm);
    await act(async () => { await Promise.resolve(); });

    await waitFor(() => {
      const posts = calls.filter((c) => c.method === "POST");
      expect(posts).toHaveLength(1);
      expect(posts[0]!.url).toBe(`/superfish/api/bots/${BOT_ID}/writer/release`);
      expect(posts[0]!.body).toMatchObject({
        fromSessionUid: HOLDER,
        reason: "owner_panel_release",
        actor: "owner",
      });
    });
    expect(calls.some((c) => c.url.includes("/writer/takeover"))).toBe(false);
    const serialized = JSON.stringify(calls);
    expect(serialized).not.toContain("panel-released-");

    await waitFor(() => {
      expect(screen.getAllByText(/已释放「O-02 释放回归」的编辑权限/).length).toBeGreaterThan(0);
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "编辑权限" })).toBeNull();
    });

    // The list was reloaded without activeWriter and the UI reflects the unlocked bot.
    await waitFor(() => {
      expect(calls.filter((c) => c.method === "GET" && c.url === "/superfish/api/bots").length).toBeGreaterThan(1);
    });
    fireEvent.click(screen.getByRole("button", { name: "编辑权限" }));
    await act(async () => { await Promise.resolve(); });
    await screen.findByRole("dialog", { name: "编辑权限" });
    expect(await screen.findByText("当前无人编辑")).toBeTruthy();
    const unlockedTrigger = screen.getByRole("button", { name: "释放编辑权限" });
    expect((unlockedTrigger as HTMLButtonElement).disabled).toBe(true);
  });
});
