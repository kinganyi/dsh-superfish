// @vitest-environment jsdom
/**
 * Identity / membership UI regressions (`tests/identity-membership-ui.test.ts`).
 *
 * Locks the display layer to the exact-session membership kernel:
 *  - a same-BOT shadow session never borrows the PM/leader badge;
 *  - the stored actor is shown before the BOT display name;
 *  - system messages carry no seat badge;
 *  - legacy rows only get a seat when that BOT has exactly one active seat;
 *  - remote receipts with `artifactsWarning` render as a warning, not a clean success;
 *  - hop-blocked messages keep the one-shot owner action and the console shows a live banner;
 *  - short host-session codes / binding states / replacement warnings are derived from DTOs.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSuperfishCache } from "../src/client/cache.ts";
import type { BotBriefDto, ProjectMembershipDto, RoomDto, RoomMessageDto } from "../src/client/api.ts";
import { ChatMessage } from "../src/client/pages/projects/ChatMessage.tsx";
import { SteeringConsole } from "../src/client/pages/projects/SteeringConsole.tsx";
import {
  LEGACY_UNKNOWN_BADGE,
  UNMATCHED_MEMBER_BADGE,
  resolveRoomMessageSpeaker,
} from "../src/client/pages/projects/speaker.ts";
import {
  deriveRebindCandidateView,
  deriveRosterRowView,
  deriveSessionBinding,
  describeSeatReplacement,
  findOccupiedSeat,
  sessionOptionHint,
  sessionOptionLabel,
} from "../src/client/pages/projects/rosterView.ts";
import { shortHostSessionId } from "../src/domain/session-membership.ts";

const PM_HOST = "session-82ea934e-0000-4000-8000-000000000001";
const LEADER_HOST = "session-f5a28e0e-55a7-4c3b-9a10-0123456789ab";
const LEADER_UID = "ses_leader";
const PM_UID = "ses_pm";
const SHADOW_UID = "ses_shadow";
const SHARED_BOT = "bot_shared";
const ACTOR = "超级肥鱼（本机 lead · 驻点复测）";

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear() { data.clear(); },
    getItem(key) { return data.has(key) ? data.get(key)! : null; },
    key(index) { return Array.from(data.keys())[index] ?? null; },
    removeItem(key) { data.delete(key); },
    setItem(key, value) { data.set(String(key), String(value)); },
  };
}
const testLocalStorage = memoryStorage();
const jsdomStorage = (globalThis as typeof globalThis & {
  jsdom?: { window?: { localStorage?: Storage } };
}).jsdom?.window?.localStorage;

function makeMembership(overrides: Partial<ProjectMembershipDto> & Pick<ProjectMembershipDto, "membershipId">): ProjectMembershipDto {
  return {
    membershipId: overrides.membershipId,
    projectId: "prj_1",
    streamId: null,
    streamName: null,
    botId: SHARED_BOT,
    botName: "超级肥鱼",
    role: "worker",
    sessionUid: `ses_${overrides.membershipId}`,
    hostSessionId: `session-${overrides.membershipId}-0000-4000-8000-000000000000`,
    sessionTitle: "同名会话",
    sessionStatus: "active",
    presetId: "standard",
    title: "成员",
    status: "active",
    assignedBy: "owner",
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

function seats(): ProjectMembershipDto[] {
  return [
    makeMembership({
      membershipId: "pm-seat",
      role: "pm",
      sessionUid: PM_UID,
      hostSessionId: PM_HOST,
      sessionTitle: "czhy-外驻",
      presetId: "super-agent-pm",
      title: "项目经理",
    }),
    makeMembership({
      membershipId: "leader-seat",
      role: "leader",
      streamId: "str_rd",
      streamName: "研发线",
      sessionUid: LEADER_UID,
      hostSessionId: LEADER_HOST,
      sessionTitle: "czhy-外驻",
      title: "研发线负责人",
    }),
  ];
}

let messageSeq = 0;
function makeMessage(overrides: Partial<RoomMessageDto> = {}): RoomMessageDto {
  messageSeq += 1;
  return {
    messageId: `msg_${messageSeq}`,
    roomId: "room_main",
    sessionUid: SHADOW_UID,
    botId: SHARED_BOT,
    botName: "超级肥鱼",
    actor: ACTOR,
    kind: "status",
    body: "推进组测试消息",
    refs: [],
    createdAt: "2026-12-20T05:00:00.000Z",
    ...overrides,
  };
}

const bots: BotBriefDto[] = [
  { botId: SHARED_BOT, name: "超级肥鱼", kind: "agent", isFlagship: true, status: "active" },
];

function chatProps(message: RoomMessageDto, overrides: Record<string, unknown> = {}) {
  return {
    message,
    memberships: seats(),
    bots,
    streams: [],
    main: true,
    filtered: false,
    busy: false,
    retrying: false,
    onFilter: () => {},
    onReply: () => {},
    onPreview: () => {},
    onRetry: () => {},
    ...overrides,
  };
}

interface FakeResponse {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}

function jsonResponse(data: unknown, status = 200): FakeResponse {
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

function makeRooms(projectKey: string): [RoomDto, RoomDto] {
  const base = {
    projectId: `p-${projectKey}`,
    status: "active" as const,
    messageCount: 0,
    lastMessageAt: null,
    createdBy: "system",
    createdAt: "2026-12-20T00:00:00.000Z",
  };
  return [
    { ...base, roomId: `main-${projectKey}`, name: "项目推进小组", topic: "" },
    { ...base, roomId: `side-${projectKey}`, name: "设计讨论", topic: "方案细节" },
  ];
}

beforeEach(() => {
  clearSuperfishCache();
  // Node 26 shadows jsdom's window.localStorage with an unavailable built-in.
  if (!window.localStorage) {
    Object.defineProperty(window, "localStorage", { value: jsdomStorage ?? testLocalStorage, configurable: true });
  }
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  window.localStorage.clear();
});

describe("resolveRoomMessageSpeaker (pure)", () => {
  it("shadow session of the same BOT never borrows the PM/leader seat; actor stays visible", () => {
    const speaker = resolveRoomMessageSpeaker(makeMessage({ sessionUid: SHADOW_UID, actor: ACTOR }), seats(), { bots });
    expect(speaker.member).toBeNull();
    expect(speaker.basis).toBe("none");
    expect(speaker.mine).toBe(false);
    expect(speaker.displayName).toBe(ACTOR);
    expect(speaker.botLabel).toBe("超级肥鱼");
    expect(speaker.botId).toBe(SHARED_BOT);
    expect(speaker.badge?.label).toBe(UNMATCHED_MEMBER_BADGE);
  });

  it("exact leader session resolves the leader seat; BOT mismatch makes it unmatched", () => {
    const ok = resolveRoomMessageSpeaker(
      makeMessage({ sessionUid: LEADER_UID, botId: SHARED_BOT, actor: "研发线负责人（驻点）" }),
      seats(),
      { bots },
    );
    expect(ok.member?.membershipId).toBe("leader-seat");
    expect(ok.member?.role).toBe("leader");
    expect(ok.basis).toBe("session_exact");
    expect(ok.displayName).toBe("研发线负责人（驻点）");
    expect(ok.badge).toBeNull();

    const wrongBot = resolveRoomMessageSpeaker(
      makeMessage({ sessionUid: LEADER_UID, botId: "bot_other" }),
      seats(),
      { bots },
    );
    expect(wrongBot.member).toBeNull();
    expect(wrongBot.badge?.label).toBe(UNMATCHED_MEMBER_BADGE);
  });

  it("system messages never match a seat, even when they carry the leader sessionUid", () => {
    const speaker = resolveRoomMessageSpeaker(
      makeMessage({
        sessionUid: LEADER_UID,
        botId: null,
        actor: "system",
        deliveryDetail: { senderOrigin: "system" },
      }),
      seats(),
      { bots },
    );
    expect(speaker.member).toBeNull();
    expect(speaker.basis).toBe("system");
    expect(speaker.displayName).toBe("system");
    expect(speaker.badge?.label).toBe("系统");
  });

  it("legacy rows without sessionUid only use a seat when exactly one active same-BOT seat exists", () => {
    const ambiguous = resolveRoomMessageSpeaker(
      makeMessage({ sessionUid: null, botId: SHARED_BOT, actor: "旧消息发送者" }),
      seats(),
      { bots },
    );
    expect(ambiguous.member).toBeNull();
    expect(ambiguous.basis).toBe("none");
    expect(ambiguous.displayName).toBe("旧消息发送者");
    expect(ambiguous.badge?.label).toBe(LEGACY_UNKNOWN_BADGE);

    const onlyLeader = [seats()[1]!];
    const unique = resolveRoomMessageSpeaker(
      makeMessage({ sessionUid: null, botId: SHARED_BOT, actor: "旧消息发送者" }),
      onlyLeader,
      { bots },
    );
    expect(unique.member?.membershipId).toBe("leader-seat");
    expect(unique.basis).toBe("legacy_bot_unique");
    expect(unique.badge).toBeNull();
  });

  it("owner messages stay '我' and inactive seats never match", () => {
    const owner = resolveRoomMessageSpeaker(
      makeMessage({ sessionUid: null, botId: null, botName: null, actor: "owner", deliveryDetail: { senderOrigin: "human_owner" } }),
      seats(),
      { bots },
    );
    expect(owner.mine).toBe(true);
    expect(owner.displayName).toBe("我");
    expect(owner.badge).toBeNull();

    const inactive = [makeMembership({ membershipId: "leader-off", sessionUid: LEADER_UID, status: "inactive", role: "leader" })];
    const speaker = resolveRoomMessageSpeaker(makeMessage({ sessionUid: LEADER_UID }), inactive, { bots });
    expect(speaker.member).toBeNull();
    expect(speaker.badge?.label).toBe(UNMATCHED_MEMBER_BADGE);
  });
});

describe("ChatMessage identity rendering", () => {
  it("shadow session shows the actor + neutral unmatched badge and no PM/leader role badge", () => {
    const view = render(createElement(ChatMessage, chatProps(makeMessage({ sessionUid: SHADOW_UID, actor: ACTOR }))));
    expect(screen.getByText(ACTOR)).toBeTruthy();
    expect(screen.getByText(UNMATCHED_MEMBER_BADGE)).toBeTruthy();
    expect(screen.getByText("BOT：超级肥鱼")).toBeTruthy();
    expect(screen.queryByText("项目经理")).toBeNull();
    expect(screen.queryByText("研发线负责人")).toBeNull();
    expect(screen.queryByText("工作线负责人")).toBeNull();
    expect(view.container.textContent).toContain("推进组测试消息");
  });

  it("real leader shows the leader badge (stream name), not PM", () => {
    render(createElement(ChatMessage, chatProps(makeMessage({
      sessionUid: LEADER_UID,
      actor: "研发线负责人（驻点）",
    }))));
    expect(screen.getByText("研发线负责人")).toBeTruthy();
    expect(screen.queryByText("项目经理")).toBeNull();
    expect(screen.queryByText(UNMATCHED_MEMBER_BADGE)).toBeNull();
  });

  it("system message with a seat's sessionUid renders no member role badge", () => {
    render(createElement(ChatMessage, chatProps(makeMessage({
      sessionUid: LEADER_UID,
      botId: null,
      actor: "system",
      deliveryDetail: { senderOrigin: "system" },
    }))));
    expect(screen.getByText("系统")).toBeTruthy();
    expect(screen.queryByText("研发线负责人")).toBeNull();
    expect(screen.queryByText("项目经理")).toBeNull();
  });

  it("artifactsWarning turns the receipt into a warning badge and the expanded receipt lists the warning", () => {
    const warning = "workspace 文件超过 2000 个，未生成产物清单";
    const message = makeMessage({
      sessionUid: LEADER_UID,
      deliveryStatus: "delivered",
      deliveryDetail: {
        targets: [{
          membershipId: "leader-seat",
          botId: SHARED_BOT,
          botName: "超级肥鱼",
          role: "leader",
          hostSessionId: LEADER_HOST,
          autoSpawned: false,
          status: "delivered",
          taskId: "task_1",
          nodeId: "stn_1",
          nodeName: "远端驻点",
          remoteState: "replied",
          artifactsWarning: warning,
        }],
      },
    });
    render(createElement(ChatMessage, chatProps(message)));
    expect(screen.getByText("远端已回执 · 产物未回传")).toBeTruthy();
    expect(screen.queryByText("产物未回传：" + warning)).toBeNull();
    fireEvent.click(screen.getByTitle("查看投递回执"));
    expect(screen.getByText("产物未回传：" + warning)).toBeTruthy();
    expect(screen.getByText("推进组测试消息")).toBeTruthy();
  });

  it("hop-blocked message keeps the one-shot retry action, shows the full reason inline, and keeps an expand affordance", () => {
    const reason = "已达自动流转上限（2 跳，当前 2 跳），防止 BOT 互聊死循环，待你处理。";
    const onRetry = vi.fn();
    render(createElement(ChatMessage, chatProps(makeMessage({
      deliveryStatus: "skipped",
      deliveryDetail: { blockedByHopLimit: true, reason },
    }), { onRetry })));
    expect(screen.getByText(reason)).toBeTruthy();
    expect(screen.getByText("查看完整原因")).toBeTruthy();
    const button = screen.getByRole("button", { name: "仅放行这条被自动流转上限拦截的消息（不重置后续跳数上限）" });
    expect(button.textContent).toContain("待你处理：仅放行本条一次");
    fireEvent.click(button);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("高频截断，点击继续")).toBeNull();
    fireEvent.click(screen.getByText("查看完整原因"));
    expect(screen.getByRole("button", { name: "仅放行这条被自动流转上限拦截的消息（不重置后续跳数上限）" })).toBeTruthy();
  });
});

describe("SteeringConsole hop-blocked visibility", () => {
  function consoleProps(
    projectKey: string,
    rooms: readonly RoomDto[],
    messages: RoomMessageDto[],
    selectedRoomId = rooms[0]!.roomId,
  ) {
    return {
      projectKey,
      projectId: `p-${projectKey}`,
      rooms,
      selectedRoomId,
      onSelectRoom: () => {},
      steeringRoomId: rooms[0]!.roomId,
      memberships: seats(),
      streams: [],
      messages,
      onMessagesChanged: () => {},
      onProjectChanged: () => {},
      focus: false,
      onToggleFocus: () => {},
      onError: () => {},
      onNotice: () => {},
    };
  }

  function blockedMessage(roomId: string, overrides: Partial<RoomMessageDto> = {}) {
    return makeMessage({
      roomId,
      sessionUid: LEADER_UID,
      deliveryStatus: "skipped",
      deliveryDetail: { blockedByHopLimit: true, reason: "已达自动流转上限（2 跳）" },
      ...overrides,
    });
  }

  it("shows a compact aria-live banner only for the current room, with full safety copy in title, in focus mode too", () => {
    const projectKey = "hop-banner";
    const rooms = makeRooms(projectKey);
    const blocked = blockedMessage(rooms[0]!.roomId);
    const sideNormal = makeMessage({
      roomId: rooms[1]!.roomId,
      sessionUid: LEADER_UID,
      deliveryStatus: "delivered",
    });
    const props = consoleProps(projectKey, rooms, [blocked, sideNormal]);
    const first = render(createElement(SteeringConsole, props));
    const banner = screen.getByRole("status");
    expect(banner.getAttribute("aria-live")).toBe("polite");
    expect(banner.getAttribute("data-count")).toBe("1");
    expect(banner.textContent).toContain("有 1 条 BOT 消息达到自动流转上限，待放行。");
    expect(banner.textContent).not.toContain("仅放行本条一次");
    expect(banner.textContent).not.toContain("系统不会自动绕过");
    expect(banner.getAttribute("title")).toContain("仅放行本条一次");
    expect(banner.getAttribute("title")).toContain("不会重置后续跳数上限");
    expect(banner.getAttribute("title")).toContain("系统不会自动绕过");
    expect(screen.getByRole("button", { name: "查看待处理" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "关闭提示" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "我来发新消息" })).toBeNull();
    expect(screen.queryByText("我来发新消息")).toBeNull();
    expect(document.querySelector(".sf-chat-hop-chip")).toBeNull();
    first.unmount();

    const focused = render(createElement(SteeringConsole, { ...props, focus: true }));
    expect(focused.container.querySelector(".sf-chat-hopbar")?.getAttribute("role")).toBe("status");
    focused.unmount();

    render(createElement(SteeringConsole, { ...props, selectedRoomId: rooms[1]!.roomId }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.querySelector(".sf-chat-hopbar")).toBeNull();
    expect(document.querySelector(".sf-chat-hop-chip")).toBeNull();
  });

  it("closes without retrying or marking messages handled, shows a quiet chip, and stays closed after remount", () => {
    const projectKey = "hop-close-persist";
    const rooms = makeRooms(projectKey);
    const blocked = blockedMessage(rooms[0]!.roomId);
    const props = consoleProps(projectKey, rooms, [blocked]);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const first = render(createElement(SteeringConsole, props));

    fireEvent.click(screen.getByRole("button", { name: "关闭提示" }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.querySelector(".sf-chat-hopbar")).toBeNull();
    const chip = screen.getByRole("button", { name: /1 条待放行/ });
    expect(chip.classList.contains("sf-chat-hop-chip")).toBe(true);
    expect(chip.textContent).toBe("1 条待放行");
    expect(chip.getAttribute("title")).toContain("点击展开提示");
    expect(fetchMock).not.toHaveBeenCalled();
    const storageKey = `superfish.steering.hop-dismissed.v1:${encodeURIComponent(projectKey)}:${encodeURIComponent(blocked.roomId)}`;
    expect(JSON.parse(window.localStorage.getItem(storageKey) ?? "null")).toEqual([blocked.messageId]);

    first.unmount();
    render(createElement(SteeringConsole, props));
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.querySelector(".sf-chat-hopbar")).toBeNull();
    expect(screen.getByRole("button", { name: /1 条待放行/ }).textContent).toBe("1 条待放行");
  });

  it("shows the banner again when a new blocked message appears after dismissal", () => {
    const projectKey = "hop-new-blocked";
    const rooms = makeRooms(projectKey);
    const firstBlocked = blockedMessage(rooms[0]!.roomId);
    const props = consoleProps(projectKey, rooms, [firstBlocked]);
    const view = render(createElement(SteeringConsole, props));
    fireEvent.click(screen.getByRole("button", { name: "关闭提示" }));
    expect(document.querySelector(".sf-chat-hop-chip")).not.toBeNull();

    const secondBlocked = blockedMessage(rooms[0]!.roomId);
    view.rerender(createElement(SteeringConsole, { ...props, messages: [firstBlocked, secondBlocked] }));
    const banner = screen.getByRole("status");
    expect(banner.getAttribute("data-count")).toBe("2");
    expect(banner.textContent).toContain("有 2 条 BOT 消息达到自动流转上限，待放行。");
    expect(document.querySelector(".sf-chat-hop-chip")).toBeNull();
  });

  it("clicking the chip re-expands the banner and does not duplicate the chip", () => {
    const projectKey = "hop-chip-reopen";
    const rooms = makeRooms(projectKey);
    const blocked = blockedMessage(rooms[0]!.roomId);
    render(createElement(SteeringConsole, consoleProps(projectKey, rooms, [blocked])));
    fireEvent.click(screen.getByRole("button", { name: "关闭提示" }));
    const chip = screen.getByRole("button", { name: /1 条待放行/ });
    fireEvent.click(chip);
    const banner = screen.getByRole("status");
    expect(banner.getAttribute("aria-live")).toBe("polite");
    expect(banner.textContent).toContain("查看待处理");
    expect(screen.getByRole("button", { name: "关闭提示" })).toBeTruthy();
    expect(document.querySelector(".sf-chat-hop-chip")).toBeNull();
  });

  it("room switches read that room's dismissals and reset manual expansion; cleared blocks leave no marker", () => {
    const projectKey = "hop-room-scope";
    const rooms = makeRooms(projectKey);
    const blockedMain = blockedMessage(rooms[0]!.roomId);
    const blockedSide = blockedMessage(rooms[1]!.roomId);
    const normal = makeMessage({ roomId: rooms[0]!.roomId, deliveryStatus: "delivered" });
    const props = consoleProps(projectKey, rooms, [blockedMain, blockedSide]);
    const view = render(createElement(SteeringConsole, props));
    fireEvent.click(screen.getByRole("button", { name: "关闭提示" }));
    expect(screen.getByRole("button", { name: /1 条待放行/ })).toBeTruthy();

    view.rerender(createElement(SteeringConsole, { ...props, selectedRoomId: rooms[1]!.roomId }));
    expect(screen.getByRole("status").textContent).toContain("有 1 条 BOT 消息达到自动流转上限，待放行。");
    expect(document.querySelector(".sf-chat-hop-chip")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "关闭提示" }));
    fireEvent.click(screen.getByRole("button", { name: /1 条待放行/ }));
    expect(screen.getByRole("status")).toBeTruthy();

    view.rerender(createElement(SteeringConsole, { ...props, selectedRoomId: rooms[0]!.roomId }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("button", { name: /1 条待放行/ })).toBeTruthy();
    expect(document.querySelector(".sf-chat-hop-chip")).not.toBeNull();
    view.unmount();

    const noBlocksProps = consoleProps("hop-no-blocks", rooms, [normal]);
    const empty = render(createElement(SteeringConsole, noBlocksProps));
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.querySelector(".sf-chat-hopbar")).toBeNull();
    expect(document.querySelector(".sf-chat-hop-chip")).toBeNull();
    empty.unmount();

    const closeAndClear = consoleProps("hop-clear-blocks", rooms, [blockedMain]);
    const cleared = render(createElement(SteeringConsole, closeAndClear));
    fireEvent.click(screen.getByRole("button", { name: "关闭提示" }));
    expect(document.querySelector(".sf-chat-hop-chip")).not.toBeNull();
    cleared.rerender(createElement(SteeringConsole, { ...closeAndClear, messages: [normal] }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.querySelector(".sf-chat-hop-chip")).toBeNull();
  });

  it("treats a malformed dismissal record as empty and still closes normally", () => {
    const projectKey = "hop-bad-storage";
    const rooms = makeRooms(projectKey);
    const blocked = blockedMessage(rooms[0]!.roomId);
    const storageKey = `superfish.steering.hop-dismissed.v1:${encodeURIComponent(projectKey)}:${encodeURIComponent(blocked.roomId)}`;
    window.localStorage.setItem(storageKey, "{not-json");
    render(createElement(SteeringConsole, consoleProps(projectKey, rooms, [blocked])));
    expect(screen.getByRole("status")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "关闭提示" }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.querySelector(".sf-chat-hop-chip")).not.toBeNull();
    expect(JSON.parse(window.localStorage.getItem(storageKey) ?? "null")).toEqual([blocked.messageId]);
  });

  it("handleRetry success notice states the one-time owner release does not reset the hop cap", async () => {
    const projectKey = "hop-retry";
    const rooms = makeRooms(projectKey);
    const blocked = makeMessage({
      roomId: rooms[0]!.roomId,
      sessionUid: LEADER_UID,
      deliveryStatus: "skipped",
      deliveryDetail: { blockedByHopLimit: true, reason: "已达自动流转上限（2 跳）" },
    });
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const onNotice = vi.fn();
    render(createElement(SteeringConsole, {
      projectKey,
      projectId: `p-${projectKey}`,
      rooms,
      selectedRoomId: rooms[0]!.roomId,
      onSelectRoom: () => {},
      steeringRoomId: rooms[0]!.roomId,
      memberships: seats(),
      streams: [],
      messages: [blocked],
      onMessagesChanged: () => {},
      onProjectChanged: () => {},
      focus: false,
      onToggleFocus: () => {},
      onError: () => {},
      onNotice,
    }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "仅放行这条被自动流转上限拦截的消息（不重置后续跳数上限）" }));
    });
    await waitFor(() => expect(onNotice).toHaveBeenCalledTimes(1));
    expect(onNotice.mock.calls[0]![0]).toContain("仅获得一次人工放行，不重置后续跳数上限");
    expect(String(fetchMock.mock.calls[0]![0])).toBe(`/superfish/api/projects/${projectKey}/steering/${blocked.messageId}/retry`);
  });
});

describe("short session ids & roster binding views", () => {
  it("shortHostSessionId returns 8-char codes and '' for empty input", () => {
    expect(shortHostSessionId(LEADER_HOST)).toBe("f5a28e0e");
    expect(shortHostSessionId("ses_01MA2BJRXYZ")).toBe("A2BJRXYZ");
    expect(shortHostSessionId(null)).toBe("");
    expect(shortHostSessionId("")).toBe("");
  });

  it("deriveRosterRowView adds sessionShortId while keeping the old fields", () => {
    const view = deriveRosterRowView(seats()[1]!);
    expect(view.sessionShortId).toBe("f5a28e0e");
    expect(view.sessionLabel).toBe("czhy-外驻");
    expect(view.roleLabel).toBe("工作线负责人");
    expect(view.streamLabel).toBe("研发线");
    expect(view.sessionBound).toBe(true);
  });

  it("deriveSessionBinding distinguishes a bound seat from an ordinary unbound session", () => {
    expect(deriveSessionBinding(LEADER_UID, seats())).toMatchObject({
      bound: true,
      role: "leader",
      roleLabel: "工作线负责人",
      streamName: "研发线",
      label: "已绑定：工作线负责人 · 研发线",
    });
    expect(deriveSessionBinding(SHADOW_UID, seats())).toMatchObject({
      bound: false,
      label: "普通会话 · 未绑定岗位",
    });
    expect(deriveSessionBinding(null, seats()).label).toBe("普通会话 · 未绑定岗位");
  });

  it("option label carries the short code; hint carries binding state and full session id", () => {
    const session = {
      sessionId: LEADER_HOST,
      sessionUid: SHADOW_UID,
      title: "czhy-外驻",
      status: "idle",
      botName: "超级肥鱼",
      projectKey: "czhy",
    };
    expect(sessionOptionLabel(session)).toBe("czhy-外驻 · idle · #f5a28e0e");
    expect(sessionOptionLabel({ ...session, sessionId: "session-82ea934e-0000-4000-8000-000000000001" })).toContain("#82ea934e");
    const hint = sessionOptionHint(session, seats());
    expect(hint).toContain("普通会话 · 未绑定岗位");
    expect(hint).toContain(LEADER_HOST);
    expect(sessionOptionHint({ ...session, sessionUid: LEADER_UID }, seats())).toContain("已绑定：工作线负责人 · 研发线");
  });

  it("rebind candidates keep the current seat selectable, mark unbound sessions, and block seats of other active roles", () => {
    const [pm, leader] = seats();
    const base = { title: "同名会话", status: "idle", botName: "超级肥鱼", projectKey: "czhy" };
    const current = deriveRebindCandidateView({ ...base, sessionId: LEADER_HOST, sessionUid: LEADER_UID }, leader!, seats());
    expect(current).toMatchObject({ isCurrent: true, blocked: false, disabled: false });
    expect(current.hint).toContain("当前绑定");

    const ordinary = deriveRebindCandidateView({ ...base, sessionId: "session-abcdef12-0000-4000-8000-000000000000", sessionUid: SHADOW_UID }, leader!, seats());
    expect(ordinary).toMatchObject({ isCurrent: false, blocked: false, disabled: false });
    expect(ordinary.hint).toContain("普通会话 · 未绑定岗位");

    const otherSeat = deriveRebindCandidateView({ ...base, sessionId: PM_HOST, sessionUid: PM_UID }, leader!, seats());
    expect(otherSeat).toMatchObject({ isCurrent: false, blocked: true, disabled: true });
    expect(otherSeat.hint).toContain("已绑定其他岗位");
    expect(otherSeat.hint).toContain("项目经理");
    expect(pm).toBeTruthy();
  });

  it("slot occupancy and replacement warning list the old session's short code and the runtime-location semantics", () => {
    const occupied = findOccupiedSeat(seats(), { role: "pm", botId: SHARED_BOT, streamId: "" });
    expect(occupied?.membershipId).toBe("pm-seat");
    expect(findOccupiedSeat(seats(), { role: "leader", botId: SHARED_BOT, streamId: "str_rd" })?.membershipId).toBe("leader-seat");
    expect(findOccupiedSeat(seats(), { role: "leader", botId: SHARED_BOT, streamId: "str_other" })).toBeNull();
    expect(findOccupiedSeat(seats(), { role: "", botId: SHARED_BOT, streamId: "" })).toBeNull();
    expect(findOccupiedSeat(seats(), { role: "worker", botId: SHARED_BOT, streamId: "" })).toBeNull();

    const warning = describeSeatReplacement(seats()[1]!);
    expect(warning).toContain("将替换当前工作线负责人");
    expect(warning).toContain("#f5a28e0e");
    expect(warning).toContain("旧会话将退役并归档");
    expect(warning).toContain("岗位的运行位置保留在该席位");
    expect(warning).toContain("新会话继承该运行位置");
  });
});
