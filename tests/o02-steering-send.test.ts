// @vitest-environment jsdom
/**
 * O-02 client regressions for project steering / room message submission.
 *
 * The audit found that clearing the composer draft inside a setState updater
 * is skipped when the project switch unmounts the console while a send is in
 * flight: switching back rehydrates the already-sent text and invites a
 * duplicate instruction. These tests mount the real SteeringConsole + real
 * fetchSuperfish transport (only global fetch is stubbed).
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SteeringConsole } from "../src/client/pages/projects/SteeringConsole.tsx";
import {
  loadSteeringDraft,
  saveSteeringDraft,
} from "../src/client/pages/projects/steeringDrafts.ts";
import { emptyDraft } from "../src/client/pages/projects/ChatComposer.tsx";
import { clearSuperfishCache } from "../src/client/cache.ts";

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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

type ConsoleProps = ComponentProps<typeof SteeringConsole>;
type Room = ConsoleProps["rooms"][number];

let seq = 0;
function nextKey(tag: string): string {
  seq += 1;
  return `o02-${tag}-${String(seq)}-${String(Date.now())}`;
}

function makeRooms(projectKey: string): [Room, Room] {
  const base = {
    projectId: `p-${projectKey}`,
    status: "active" as const,
    messageCount: 0,
    lastMessageAt: null,
    createdBy: "system",
    createdAt: "2026-12-19T00:00:00.000Z",
  };
  return [
    { ...base, roomId: `main-${projectKey}`, name: "项目推进小组", topic: "" },
    { ...base, roomId: `side-${projectKey}`, name: "设计讨论组", topic: "方案细节" },
  ];
}

function makeProps(projectKey: string, rooms: readonly Room[], selectedRoomId: string): ConsoleProps {
  return {
    projectKey,
    projectId: `p-${projectKey}`,
    rooms,
    selectedRoomId,
    onSelectRoom: () => {},
    steeringRoomId: rooms[0]!.roomId,
    memberships: [],
    streams: [],
    messages: [],
    onMessagesChanged: () => {},
    onProjectChanged: () => {},
    focus: false,
    onToggleFocus: () => {},
    onError: () => {},
    onNotice: () => {},
  };
}

function postCalls(mock: ReturnType<typeof vi.fn>): Array<[string, RequestInit | undefined]> {
  return (mock.mock.calls as Array<[RequestInfo | URL, RequestInit | undefined]>)
    .filter(([, init]) => String(init?.method ?? "GET").toUpperCase() === "POST")
    .map(([url, init]) => [String(url), init]);
}

function composer(): HTMLTextAreaElement {
  return screen.getByRole("textbox", { name: "输入消息" }) as HTMLTextAreaElement;
}

function sendButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "发送" }) as HTMLButtonElement;
}

beforeEach(() => {
  clearSuperfishCache();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe("O-02 SteeringConsole send/draft regressions", () => {
  it("切项目卸载后推进组消息成功：原项目落盘草稿被显式清除，回切不重现，不误伤其他项目草稿", async () => {
    const projectA = nextKey("switch-a");
    const projectB = nextKey("switch-b");
    const roomsA = makeRooms(projectA);
    const roomsB = makeRooms(projectB);
    saveSteeringDraft(projectB, roomsB[0]!.roomId, { ...emptyDraft, body: "B 项目的未发草稿" });

    const pending = deferred<FakeFetchResponse>();
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/steering/post") && String(init?.method).toUpperCase() === "POST") return pending.promise;
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = render(createElement(SteeringConsole, makeProps(projectA, roomsA, roomsA[0]!.roomId)));
    fireEvent.change(composer(), { target: { value: "推进：请立即复核交付清单" } });
    expect(loadSteeringDraft(projectA, roomsA[0]!.roomId)?.body).toBe("推进：请立即复核交付清单");

    await act(async () => {
      fireEvent.click(sendButton());
    });
    expect(postCalls(fetchMock)).toHaveLength(1);
    const [postUrl, postInit] = postCalls(fetchMock)[0]!;
    expect(postUrl).toBe(`/superfish/api/projects/${projectA}/steering/post`);
    expect(JSON.parse(String(postInit?.body))).toMatchObject({ body: "推进：请立即复核交付清单" });

    // Project switch unmounts SteeringConsole before the POST resolves.
    first.unmount();
    expect(loadSteeringDraft(projectA, roomsA[0]!.roomId)?.body).toBe("推进：请立即复核交付清单");

    await act(async () => {
      pending.resolve(jsonResponse({ messageId: "msg-1" }, 201));
    });
    await waitFor(() => expect(loadSteeringDraft(projectA, roomsA[0]!.roomId)).toBeUndefined());
    expect(Object.keys(sessionStorage).filter((key) => key.includes(projectA))).toEqual([]);
    // A different project's draft is never touched by the old send.
    expect(loadSteeringDraft(projectB, roomsB[0]!.roomId)?.body).toBe("B 项目的未发草稿");

    render(createElement(SteeringConsole, makeProps(projectA, roomsA, roomsA[0]!.roomId)));
    expect(composer().value).toBe("");
    expect(postCalls(fetchMock)).toHaveLength(1);
  });

  it("回切时 POST 尚未返回：新挂载实例的输入框随落盘草稿清除而同步清空（不依赖旧实例 setState）", async () => {
    const projectKey = nextKey("return-early");
    const rooms = makeRooms(projectKey);
    const pending = deferred<FakeFetchResponse>();
    const fetchMock = vi.fn(() => pending.promise);
    vi.stubGlobal("fetch", fetchMock);

    const first = render(createElement(SteeringConsole, makeProps(projectKey, rooms, rooms[0]!.roomId)));
    fireEvent.change(composer(), { target: { value: "回切期间仍未返回的推进消息" } });
    await act(async () => {
      fireEvent.click(sendButton());
    });
    expect(postCalls(fetchMock)).toHaveLength(1);

    first.unmount();
    render(createElement(SteeringConsole, makeProps(projectKey, rooms, rooms[0]!.roomId)));
    // Before the response, the draft is still pending and shown.
    expect(composer().value).toBe("回切期间仍未返回的推进消息");

    await act(async () => {
      pending.resolve(jsonResponse({ messageId: "msg-2" }, 201));
    });
    await waitFor(() => expect(composer().value).toBe(""));
    await waitFor(() => expect(loadSteeringDraft(projectKey, rooms[0]!.roomId)).toBeUndefined());
    expect(postCalls(fetchMock)).toHaveLength(1);
  });

  it("快速双击发送（推进组）：同一渲染周期内只发一次 POST，成功后草稿清空", async () => {
    const projectKey = nextKey("double-main");
    const rooms = makeRooms(projectKey);
    const pending = deferred<FakeFetchResponse>();
    const fetchMock = vi.fn(() => pending.promise);
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(SteeringConsole, makeProps(projectKey, rooms, rooms[0]!.roomId)));
    fireEvent.change(composer(), { target: { value: "只应发送一次的推进消息" } });
    const button = sendButton();
    // Both click events are processed before React commits setSending(true).
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(postCalls(fetchMock)).toHaveLength(1);
    expect(JSON.parse(String(postCalls(fetchMock)[0]![1]?.body))).toEqual({ body: "只应发送一次的推进消息" });

    await act(async () => {
      pending.resolve(jsonResponse({ messageId: "msg-3" }, 201));
    });
    await waitFor(() => expect(composer().value).toBe(""));
    expect(loadSteeringDraft(projectKey, rooms[0]!.roomId)).toBeUndefined();
  });

  it("快速双击/Enter+点击（普通讨论组）：仅调用 /rooms/:id/messages 一次；完成后新消息仍可再次发送", async () => {
    const projectKey = nextKey("double-room");
    const rooms = makeRooms(projectKey);
    const pending = deferred<FakeFetchResponse>();
    let holdFirst = true;
    const fetchMock = vi.fn(() => {
      if (holdFirst) {
        holdFirst = false;
        return pending.promise; // the first burst's single POST stays pending
      }
      return Promise.resolve(jsonResponse({ messageId: "msg-later" }, 201));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(SteeringConsole, makeProps(projectKey, rooms, rooms[1]!.roomId)));
    fireEvent.change(composer(), { target: { value: "普通讨论组消息" } });
    const button = sendButton();
    await act(async () => {
      fireEvent.click(button);
      fireEvent.keyDown(composer(), { key: "Enter" });
    });
    const firstPosts = postCalls(fetchMock);
    expect(firstPosts).toHaveLength(1);
    expect(firstPosts[0]![0]).toBe(`/superfish/api/rooms/${rooms[1]!.roomId}/messages`);
    expect(JSON.parse(String(firstPosts[0]![1]?.body))).toEqual({ body: "普通讨论组消息" });

    await act(async () => {
      pending.resolve(jsonResponse({ messageId: "msg-4" }, 201));
    });
    await waitFor(() => expect(composer().value).toBe(""));
    await waitFor(() => expect(loadSteeringDraft(projectKey, rooms[1]!.roomId)).toBeUndefined());

    // The guard must release after settlement: a genuinely new message sends again.
    fireEvent.change(composer(), { target: { value: "第二条普通讨论组消息" } });
    await act(async () => {
      fireEvent.click(sendButton());
    });
    await waitFor(() => expect(postCalls(fetchMock)).toHaveLength(2));
    expect(JSON.parse(String(postCalls(fetchMock)[1]![1]?.body))).toEqual({ body: "第二条普通讨论组消息" });
    await waitFor(() => expect(composer().value).toBe(""));
  });

  it("切回后再次点击同一草稿：共享首个在途 POST（不双发），响应后两个实例均清空草稿", async () => {
    const projectKey = nextKey("remount-dedupe");
    const rooms = makeRooms(projectKey);
    const pending = deferred<FakeFetchResponse>();
    const fetchMock = vi.fn(() => pending.promise);
    vi.stubGlobal("fetch", fetchMock);

    const first = render(createElement(SteeringConsole, makeProps(projectKey, rooms, rooms[0]!.roomId)));
    fireEvent.change(composer(), { target: { value: "切回后重复提交的推进消息" } });
    await act(async () => {
      fireEvent.click(sendButton());
    });
    expect(postCalls(fetchMock)).toHaveLength(1);

    first.unmount();
    render(createElement(SteeringConsole, makeProps(projectKey, rooms, rooms[0]!.roomId)));
    expect(composer().value).toBe("切回后重复提交的推进消息");
    await act(async () => {
      fireEvent.click(sendButton());
    });
    // The second instance joined the in-flight first request instead of POSTing again.
    expect(postCalls(fetchMock)).toHaveLength(1);

    await act(async () => {
      pending.resolve(jsonResponse({ messageId: "msg-5" }, 201));
    });
    await waitFor(() => expect(composer().value).toBe(""));
    await waitFor(() => expect(loadSteeringDraft(projectKey, rooms[0]!.roomId)).toBeUndefined());
    expect(postCalls(fetchMock)).toHaveLength(1);
  });

  it("发送失败不清空草稿，错误写回原房间；随后重试成功才清除（防重登记已释放）", async () => {
    const projectKey = nextKey("failure-retry");
    const rooms = makeRooms(projectKey);
    let attempt = 0;
    const fetchMock = vi.fn(async () => {
      attempt += 1;
      return attempt === 1
        ? jsonResponse(null, 500)
        : jsonResponse({ messageId: "msg-6" }, 201);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(SteeringConsole, makeProps(projectKey, rooms, rooms[0]!.roomId)));
    fireEvent.change(composer(), { target: { value: "失败后需要重试的推进消息" } });
    await act(async () => {
      fireEvent.click(sendButton());
    });
    await waitFor(() => expect(loadSteeringDraft(projectKey, rooms[0]!.roomId)?.error).toContain("消息发送失败"));
    expect(loadSteeringDraft(projectKey, rooms[0]!.roomId)?.body).toBe("失败后需要重试的推进消息");
    expect(composer().value).toBe("失败后需要重试的推进消息");

    await act(async () => {
      fireEvent.click(sendButton());
    });
    await waitFor(() => expect(loadSteeringDraft(projectKey, rooms[0]!.roomId)).toBeUndefined());
    await waitFor(() => expect(composer().value).toBe(""));
    expect(postCalls(fetchMock)).toHaveLength(2);
  });
});
