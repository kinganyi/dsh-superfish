// @vitest-environment jsdom
/**
 * M-30-LIVE-UI-FIX-v1 判据测试（真机浏览器验收抓出的前端双缺陷回归）：
 *  1) 旁观 resolveSessions：Cordis 对未声明 inject 的 ctx.sessions 同步抛错，
 *     旧写法把 ctx.get('sessions') 挡在同一个 try 里永远执行不到。
 *  2) 右侧栏：首页自动候选（未绑定）404 不亮红错；真实项目会话下拉是主入口。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applySpectate, resolveSessions } from "../src/client/spectate/index.tsx";
import { createSpectateManager } from "../src/client/spectate/manager.ts";
import type {
  SpectateBindingLike,
  SpectateClientContext,
  SpectateEntryLike,
  SpectateEventSourceLike,
  SpectateReferenceLike,
  SpectateSessionsLike,
} from "../src/client/spectate/types.ts";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { SidebarRailView } from "../src/client/sidebar-rail/view.tsx";
import { listBoundRailSessions, type RailClient, type RailSessionOption } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto, RailNoteDto } from "../src/shared/sidebar-rail-contract.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

/* ────────────────────────────── 旁观 resolveSessions ────────────────────────────── */

interface SlotRecord {
  options: Record<string, unknown>;
  component: unknown;
  active: boolean;
}

function makeSlots() {
  const records: SlotRecord[] = [];
  const slots = {
    inject(_slot: string, callback: () => () => void): () => void {
      const disposeInner = callback();
      let called = false;
      return () => { if (!called) { called = true; disposeInner(); } };
    },
    register(options: Record<string, unknown>, component: unknown): () => void {
      const record: SlotRecord = { options, component, active: true };
      records.push(record);
      return () => { record.active = false; };
    },
  };
  return { slots, records };
}

function userMessageEntry(text: string): SpectateEntryLike {
  return {
    type: "event",
    event: {
      type: "user/message",
      seq: 1,
      time: 1_000,
      data: { id: "u1", content: [{ type: "text", text }], source: { kind: "user" } },
    },
  };
}

function makeFakeSession(sessionId: string, entries: SpectateEntryLike[] = []) {
  const listeners = new Set<() => void>();
  const unsubscribe = vi.fn();
  const subscribe = vi.fn((listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); unsubscribe(); };
  });
  const source: SpectateEventSourceLike = {
    getSnapshot: () => ({ entries, hasMore: false, revision: 1, change: { kind: "replace", entries } }),
    subscribe,
  };
  const prompt = vi.fn(async () => ({ ok: true, value: { accepted: true } }));
  const binding: SpectateBindingLike = { sessionId, eventSource: source, session: { prompt } };
  const ready = deferred<SpectateBindingLike>();
  const release = vi.fn();
  const ref: SpectateReferenceLike = { ready: ready.promise, release };
  return { sessionId, binding, ref, ready, release, subscribe, unsubscribe, prompt };
}

/** 仿 Cordis 的 Context Proxy：未声明 inject 的 ctx.sessions 属性访问同步抛异常；ctx.get(name) 正常。 */
function makeCordisProxyCtx(slots: unknown, sessions: SpectateSessionsLike) {
  const get = vi.fn((name: string) => (name === "sessions" ? sessions : undefined));
  return new Proxy({ slots, get } as unknown as SpectateClientContext, {
    get(target, prop, receiver) {
      if (prop === "sessions") throw new Error('cannot get property "sessions" without inject');
      return Reflect.get(target, prop, receiver);
    },
  });
}

/** 旧版写法逐字模拟器：先读 ctx.sessions，再读 ctx.get('sessions')，但同处一个 try。 */
function oldResolveSessionsSimulator(ctx: SpectateClientContext): SpectateSessionsLike | undefined {
  try {
    const direct = ctx.sessions;
    if (direct && typeof (direct as { retain?: unknown }).retain === "function") return direct;
    if (typeof ctx.get === "function") {
      const candidate = ctx.get("sessions");
      if (candidate && typeof (candidate as { retain?: unknown }).retain === "function") {
        return candidate as SpectateSessionsLike;
      }
    }
  } catch {
    // 旧 bug：一次异常直接跳到这里 → undefined
  }
  return undefined;
}

describe("旁观 resolveSessions：ctx.sessions 抛 inject 异常时仍走 ctx.get('sessions')", () => {
  it("旧写法模拟器返回 undefined（证明能杀死旧 Bug），新版 resolveSessions 拿到服务并投影出真实内容块", async () => {
    const fake = makeFakeSession("s1", [userMessageEntry("真实消息")]);
    const fakeSessions = { retain: vi.fn(() => fake.ref) } as unknown as SpectateSessionsLike;
    const proxyCtx = makeCordisProxyCtx({}, fakeSessions);

    expect(oldResolveSessionsSimulator(proxyCtx)).toBeUndefined();
    expect(resolveSessions(proxyCtx)).toBe(fakeSessions);

    const manager = createSpectateManager({ resolveSessions: () => resolveSessions(proxyCtx), keepAlive: false });
    await act(async () => {
      manager.open("s1", "测试会话");
      fake.ready.resolve(fake.binding);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fakeSessions.retain).toHaveBeenCalledTimes(1);
    expect(fakeSessions.retain).toHaveBeenCalledWith("s1", { source: "superfishSpectate" });
    const windowState = manager.getSnapshot().windows[0]!;
    expect(windowState.loadState).toBe("ready");
    expect(windowState.errorMessage).toBeNull();
    expect(windowState.blocks.length).toBeGreaterThan(0);
    expect(windowState.blocks[0]).toMatchObject({ kind: "user", text: "真实消息" });
    expect(fake.subscribe).toHaveBeenCalledTimes(1);
    expect(fake.release).toHaveBeenCalledTimes(0);
    manager.close("s1");
    expect(fake.release).toHaveBeenCalledTimes(1);
  });

  it("applySpectate 挂载的组件走同一条新通路：点行按钮后窗口 ready、显示 get 来的内容而不是「尚未就绪」", async () => {
    const { slots, records } = makeSlots();
    const fake = makeFakeSession("s1", [userMessageEntry("来自 get 的消息")]);
    const fakeSessions = { retain: vi.fn(() => fake.ref) } as unknown as SpectateSessionsLike;
    const proxyCtx = makeCordisProxyCtx(slots, fakeSessions);
    const dispose = applySpectate(proxyCtx);

    const Row = records.find(record => record.options.name === "sidebar.workspaces.session.row.action")!
      .component as ComponentType<{ sessionId: string; displayTitle?: string }>;
    const Overlay = records.find(record => record.options.name === "shell.overlay")!.component as ComponentType;
    render(
      <>
        <Row sessionId="s1" displayTitle="测试会话" />
        <Overlay />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "旁观此会话" }));
    await act(async () => {
      fake.ready.resolve(fake.binding);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fakeSessions.retain).toHaveBeenCalledTimes(1);
    expect(screen.getByText("来自 get 的消息")).toBeTruthy();
    expect(screen.queryByText("会话观察服务尚未就绪，请稍后重试")).toBeNull();
    dispose();
    expect(fake.release).toHaveBeenCalledTimes(1);
  });
});

describe("manager releaseAttempt：每条路径的 ref.release() 恰好一次", () => {
  it("已就绪窗口 close：unsubscribe 一次、release 恰一次，之后 disposeAll 不重复", async () => {
    const fake = makeFakeSession("s1", [userMessageEntry("x")]);
    const manager = createSpectateManager({ sessions: { retain: vi.fn(() => fake.ref) } as unknown as SpectateSessionsLike, keepAlive: false });
    await act(async () => {
      manager.open("s1", "会话一");
      fake.ready.resolve(fake.binding);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fake.subscribe).toHaveBeenCalledTimes(1);
    manager.close("s1");
    expect(fake.unsubscribe).toHaveBeenCalledTimes(1);
    expect(fake.release).toHaveBeenCalledTimes(1);
    manager.disposeAll();
    expect(fake.release).toHaveBeenCalledTimes(1);
  });

  it("open 后立即 close（ready 尚未兑现）：ready 迟到不订阅，release 总计仍恰一次", async () => {
    const fake = makeFakeSession("s1");
    const manager = createSpectateManager({ sessions: { retain: vi.fn(() => fake.ref) } as unknown as SpectateSessionsLike });
    manager.open("s1", "会话一");
    manager.close("s1");
    expect(fake.release).toHaveBeenCalledTimes(1);
    await act(async () => {
      fake.ready.resolve(fake.binding);
      await Promise.resolve();
    });
    expect(fake.subscribe).not.toHaveBeenCalled();
    expect(fake.release).toHaveBeenCalledTimes(1);
  });

  it("retry、R-39 单实例替换回收旧窗、disposeAll：每条路径的 release 都恰好一次", async () => {
    const first = makeFakeSession("s1");
    const second = makeFakeSession("s1");
    let seq = 0;
    const manager = createSpectateManager({
      sessions: { retain: vi.fn(() => (seq++ === 0 ? first.ref : second.ref)) } as unknown as SpectateSessionsLike,
    });
    manager.open("s1", "会话一");
    manager.retry("s1");
    expect(first.release).toHaveBeenCalledTimes(1);
    expect(second.release).toHaveBeenCalledTimes(0);
    await act(async () => {
      first.ready.resolve(first.binding);
      await Promise.resolve();
    });
    expect(first.release).toHaveBeenCalledTimes(1);
    await act(async () => {
      second.ready.resolve(second.binding);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(second.subscribe).toHaveBeenCalledTimes(1);
    manager.disposeAll();
    expect(second.release).toHaveBeenCalledTimes(1);

    const fakes = ["s1", "s2", "s3", "s4", "s5"].map(id => makeFakeSession(id));
    const byId = new Map(fakes.map(fake => [fake.sessionId, fake]));
    const evict = createSpectateManager({
      sessions: { retain: vi.fn((id: string) => byId.get(id)!.ref) } as unknown as SpectateSessionsLike,
    });
    for (const fake of fakes.slice(0, 4)) evict.open(fake.sessionId, fake.sessionId);
    evict.open("s5", "s5");
    // R-39 单实例：无论之前开过多少个窗口，可见窗口只保留最后打开的 s5，其余已被替换回收。
    expect(evict.getSnapshot().windows.map(w => w.sessionId)).toEqual(["s5"]);
    const releaseBeforeDispose = fakes.map(fake => fake.release.mock.calls.length);
    evict.disposeAll();
    for (let i = 0; i < fakes.length - 1; i++) {
      expect(fakes[i].release.mock.calls.length).toBe(releaseBeforeDispose[i]);
    }
    expect(fakes[4].release).toHaveBeenCalledTimes(1);
  });
});

/* ────────────────────────────── 右侧栏 store / 下拉 ────────────────────────────── */

const RAIL_TS = "2026-12-27T00:00:00.000Z";

const railContext: RailContextDto = {
  sessionUid: "ses_1", hostSessionId: "host-1", sessionTitle: "会话一", projectId: "p1", projectName: "项目一",
  botId: "b1", botName: "小鲸", role: "worker", roleLabel: "执行", streamId: "st1", executorLabel: "本机",
  mountedFunctions: [], pendingCount: 0,
};

function railNote(): RailNoteDto {
  return {
    noteId: "n1", sessionUid: "ses_1", projectId: "p1", title: "标题", body: "原文", color: null, pinned: false,
    done: false, shareWithBot: false, libraryItemId: null, librarySync: null, baseRevision: 1, deletedAt: null,
    lastSentAt: null, lastSentStatus: null, createdAt: RAIL_TS, updatedAt: RAIL_TS, sourceSessionTitle: null,
  };
}

function makeRailMocks() {
  return {
    getContext: vi.fn(async () => railContext),
    getContextReceipt: vi.fn(async () => ({ basis: "current_configured_sources", note: "说明", generatedAt: RAIL_TS, items: [], memorySummary: { count: 0, titles: [] } })),
    listFunctions: vi.fn(async () => ({ items: [] })),
    mountFunction: vi.fn(async () => ({ mountedFunctions: [] })),
    unmountFunction: vi.fn(async () => ({ mountedFunctions: [] })),
    listOutcomes: vi.fn(async () => ({ items: [], total: 0, filter: "review" as const })),
    listNotes: vi.fn(async () => ({ items: [railNote()], total: 1 })),
    createNote: vi.fn(async () => railNote()),
    updateNote: vi.fn(async () => railNote()),
    deleteNote: vi.fn(async () => railNote()),
    restoreNote: vi.fn(async () => railNote()),
    sendNote: vi.fn(async () => ({ note: railNote(), receipt: { state: "queued" as const, message: "已投递到会话队列", targetSessionUid: "ses_1" } })),
    syncNotes: vi.fn(async () => ({ sessionUid: "ses_1", total: 0, synced: 0, results: [] })),
    searchMaterials: vi.fn(async () => ({ items: [], total: 0, limit: 30, query: null, kind: "all" as const })),
    getMaterialDetail: vi.fn(async () => ({})),
    authorizeMaterial: vi.fn(async () => ({ ok: true, message: "已授权本会话使用", credentialExposed: false as const })),
    deliverBasket: vi.fn(async () => ({ state: "queued" as const, message: "已投递到会话队列", targetSessionUid: "ses_1", itemCount: 1, requestId: "r", deduplicated: false })),
    listInbox: vi.fn(async () => ({ items: [], pendingCount: 0, notes: [] })),
    answerQuestion: vi.fn(async () => ({ ticketId: "t1", status: "answered" as const, unblockedLive: true })),
    decideApproval: vi.fn(async () => ({ approvalId: "a1", decision: "approved" as const, scope: "once" as const })),
    getArtifactSnapshot: vi.fn(async () => ({ snapshot: {}, drift: "current", annotations: [] })),
    captureArtifactSnapshot: vi.fn(async () => ({})),
    reviewAnnotation: vi.fn(async () => ({})),
    listProjectSessions: vi.fn(async () => []),
  };
}

function notFoundError(): Error {
  return Object.assign(new Error("找不到该会话，请刷新后重试。"), { status: 404 });
}

describe("侧栏 store：autoCandidate 未绑定 404 静默复位", () => {
  it("autoCandidate 404 + resolveSessionUid 返回 null / 抛错 → 中性空态且无 contextError；手动 404 仍报错", async () => {
    const m = makeRailMocks();
    m.getContext.mockImplementation(async () => { throw notFoundError(); });

    const storeNull = createSidebarRailStore(m as unknown as RailClient, { resolveSessionUid: vi.fn(async () => null) });
    await storeNull.setSessionUid("host-unbound-id", { autoCandidate: true });
    expect(storeNull.getState().sessionUid).toBeNull();
    expect(storeNull.getState().context).toBeNull();
    expect(storeNull.getState().contextError).toBeNull();
    expect(storeNull.getState().contextLoading).toBe(false);

    const storeThrow = createSidebarRailStore(m as unknown as RailClient, {
      resolveSessionUid: vi.fn(async () => { throw new Error("映射失败"); }),
    });
    await storeThrow.setSessionUid("host-unbound-id", { autoCandidate: true });
    expect(storeThrow.getState().sessionUid).toBeNull();
    expect(storeThrow.getState().contextError).toBeNull();
    expect(storeThrow.getState().contextLoading).toBe(false);

    const manual = createSidebarRailStore(m as unknown as RailClient, { resolveSessionUid: vi.fn(async () => null) });
    await manual.setSessionUid("bad-manual-id");
    expect(manual.getState().contextError).toBe("找不到该会话，请刷新后重试。");
    expect(manual.getState().contextLoading).toBe(false);
  });

  it("autoCandidate 经 resolveSessionUid 映射到真实会话时仍正常加载上下文", async () => {
    const mapped = { ...railContext, sessionUid: "ses_mapped", sessionTitle: "映射到的会话" };
    const m = makeRailMocks();
    m.getContext.mockImplementation(async (uid: string) => {
      if (uid === "host-1") throw notFoundError();
      return mapped;
    });
    const store = createSidebarRailStore(m as unknown as RailClient, { resolveSessionUid: vi.fn(async () => "ses_mapped") });
    await store.setSessionUid("host-1", { autoCandidate: true });
    expect(store.getState().sessionUid).toBe("ses_mapped");
    expect(store.getState().context?.sessionTitle).toBe("映射到的会话");
    expect(store.getState().contextError).toBeNull();
  });
});

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
}

describe("listBoundRailSessions — 真实 n1 接口的会话下拉数据源", () => {
  it("读 /n1/projects + 每个项目 /sessions（真实标题字段是 name），跳过 archived，单项目失败局部跳过，按 sessionUid 去重", async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      if (url === "/superfish/api/n1/projects") {
        return jsonResponse({ ok: true, error: null, data: [
          { id: "p 1", name: "项目甲", archived: false },
          { id: "p2", name: "项目乙", archived: true },
          { id: "p3", name: "项目丙", archived: false },
          { id: "p4", name: "项目丁", archived: false },
        ] });
      }
      if (url === "/superfish/api/n1/projects/p%201/sessions") {
        return jsonResponse({ ok: true, error: null, data: [
          { sessionUid: "ses_1", hostSessionId: "host-1", name: "周报整理", botName: "小鲸", status: "active" },
          { sessionUid: "ses_2", hostSessionId: "host-2", name: "方案评审", botName: null, status: "active" },
        ] });
      }
      if (url === "/superfish/api/n1/projects/p3/sessions") {
        return jsonResponse({ ok: false, error: { code: "X", message: "坏项目" }, data: null }, 500);
      }
      if (url === "/superfish/api/n1/projects/p4/sessions") {
        return jsonResponse({ ok: true, error: null, data: [
          { sessionUid: "ses_1", hostSessionId: "host-1", name: "重复", botName: "别的" },
          { sessionUid: "ses_3", hostSessionId: null, name: "", botName: null },
        ] });
      }
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;

    const options = await listBoundRailSessions({ fetchImpl });
    expect(options).toEqual([
      { sessionUid: "ses_1", hostSessionId: "host-1", title: "周报整理", botName: "小鲸", projectId: "p 1", projectName: "项目甲" },
      { sessionUid: "ses_2", hostSessionId: "host-2", title: "方案评审", botName: null, projectId: "p 1", projectName: "项目甲" },
      { sessionUid: "ses_3", hostSessionId: "", title: "", botName: null, projectId: "p4", projectName: "项目丁" },
    ]);
    expect(calls[0]).toBe("/superfish/api/n1/projects");
    expect(calls).not.toContain("/superfish/api/n1/projects/p2/sessions");
  });
});

const OPTION_1: RailSessionOption = {
  sessionUid: "ses_1", hostSessionId: "host-1", title: "周报整理", botName: "小鲸", projectId: "p1", projectName: "项目甲",
};
const OPTION_2: RailSessionOption = {
  sessionUid: "ses_2", hostSessionId: "host-2", title: "方案评审", botName: null, projectId: "p2", projectName: "项目乙",
};

describe("SidebarRailView：首页未绑定自动候选静默 + 真实项目会话下拉主入口", () => {
  it("自动候选 404 不亮红错；下拉有 2 个可读选项；选第 2 项点「查看这个会话」后三个快速功能渲染", async () => {
    const m = makeRailMocks();
    m.getContext.mockImplementation(async (uid: string) => {
      if (uid === "ses_2") {
        return { ...railContext, sessionUid: "ses_2", hostSessionId: "host-2", sessionTitle: "方案评审", projectName: "项目乙" };
      }
      throw notFoundError();
    });
    const store = createSidebarRailStore(m as unknown as RailClient, { resolveSessionUid: vi.fn(async () => null) });
    const listSessionOptions = vi.fn(async () => [OPTION_1, OPTION_2]);
    const { container } = render(
      <SidebarRailView store={store} sessionCandidate="host-unbound-id" listSessionOptions={listSessionOptions} />,
    );
    await flush();
    await waitFor(() => expect(listSessionOptions).toHaveBeenCalled());
    await waitFor(() => expect(store.getState().sessionUid).toBeNull());
    expect(store.getState().contextError).toBeNull();
    expect(store.getState().contextLoading).toBe(false);
    expect(container.querySelector(".sfr-error")).toBeNull();

    const select = screen.getByLabelText("选择已绑定会话") as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(3));
    expect(select.options[0].textContent).toBe("选择已绑定会话");
    expect(select.options[1].textContent).toBe("项目甲 · 周报整理（小鲸）");
    expect(select.options[2].textContent).toBe("项目乙 · 方案评审");
    expect(select.options[1].value).toBe("ses_1");
    expect(select.options[2].value).toBe("ses_2");

    expect(container.querySelector("details.sfr-uid-fallback")).toBeNull();
    expect(screen.queryByText("按会话编号查找")).toBeNull();
    expect(screen.queryByLabelText("会话 UID")).toBeNull();
    expect(screen.queryByPlaceholderText("输入会话的 UID")).toBeNull();

    const openButton = container.querySelector(".sfr-row > button") as HTMLButtonElement;
    expect(openButton.textContent).toBe("查看这个会话");
    expect(openButton.disabled).toBe(true);
    fireEvent.change(select, { target: { value: "ses_2" } });
    expect(openButton.disabled).toBe(false);
    fireEvent.click(openButton);
    await waitFor(() => expect(store.getState().context?.sessionTitle).toBe("方案评审"));
    expect(store.getState().sessionUid).toBe("ses_2");
    const tabs = Array.from(container.querySelectorAll(".sfr-tabs .sfr-tab")).map(el => (el.textContent || "").replace(/\d+/g, ""));
    expect(tabs).toEqual(["项目资料", "提示词便签", "项目成果", "会话模式"]);
    expect(container.textContent).not.toContain("您");
    expect(container.textContent).not.toContain("Owner");
    expect(container.textContent).not.toMatch(/[✓✗]/);
  });

  it("加载中有「正在读取可选会话…」；失败显示人话错误并可点「重新读取」重试；空列表有说明", async () => {
    const m = makeRailMocks();
    const store = createSidebarRailStore(m as unknown as RailClient);
    let resolvePending!: (rows: RailSessionOption[]) => void;
    const pending = new Promise<RailSessionOption[]>(resolve => { resolvePending = resolve; });
    const listSessionOptions = vi.fn(() => pending);
    const first = render(<SidebarRailView store={store} listSessionOptions={listSessionOptions} />);
    expect(screen.getByText("正在读取可选会话…")).toBeTruthy();
    await act(async () => { resolvePending([]); await Promise.resolve(); await Promise.resolve(); });
    await waitFor(() => expect(screen.getByText("暂无已绑定项目的会话可选")).toBeTruthy());
    first.unmount();

    const failing = vi.fn()
      .mockRejectedValueOnce(new Error("网络断了，请稍后重试"))
      .mockResolvedValueOnce([OPTION_1]);
    render(<SidebarRailView store={store} listSessionOptions={failing} />);
    expect(await screen.findByText(/网络断了，请稍后重试/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    await waitFor(() => expect(screen.getByRole("option", { name: "项目甲 · 周报整理（小鲸）" })).toBeTruthy());
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it("手动编号兜底已整体移除：不渲染 details.sfr-uid-fallback、按会话编号查找或会话 UID 输入框；手动查不到仍亮红错（手动反馈保留）", async () => {
    const m = makeRailMocks();
    m.getContext.mockRejectedValue(notFoundError());
    const store = createSidebarRailStore(m as unknown as RailClient, { resolveSessionUid: vi.fn(async () => null) });
    const { container } = render(<SidebarRailView store={store} listSessionOptions={vi.fn(async () => [])} />);
    expect(container.querySelector("details.sfr-uid-fallback")).toBeNull();
    expect(screen.queryByText("按会话编号查找")).toBeNull();
    expect(screen.queryByLabelText("会话 UID")).toBeNull();
    expect(screen.queryByPlaceholderText("输入会话的 UID")).toBeNull();
    await act(async () => { await store.setSessionUid("bad-manual-id"); });
    await waitFor(() => expect(store.getState().contextError).toBe("找不到该会话，请刷新后重试。"));
    expect(screen.getByText("找不到该会话，请刷新后重试。")).toBeTruthy();
  });

  it("会话入口文案无硬禁词，字号检查：内联 fontSize 与样式表 font-size 全部 >=15", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const viewSource = readFileSync(join(here, "..", "src", "client", "sidebar-rail", "view.tsx"), "utf8");
    expect(viewSource).not.toContain("您");
    expect(viewSource).not.toMatch(/Owner/);
    expect(viewSource).not.toMatch(/[✓✗]/);
    for (const match of viewSource.matchAll(/fontSize:\s*(\d+)/g)) expect(Number(match[1])).toBeGreaterThanOrEqual(15);
    const css = readFileSync(join(here, "..", "src", "client", "sidebar-rail", "styles.ts"), "utf8");
    for (const match of css.matchAll(/font-size\s*:\s*(\d+)px/g)) expect(Number(match[1])).toBeGreaterThanOrEqual(15);
    for (const selector of [".sfr-session-gate p", ".sfr-session-gate select", ".sfr-session-gate input", ".sfr-session-gate button", ".sfr-session-gate summary"]) {
      expect(css).toContain(selector);
    }
  });
});

describe("resolveSessions 后备分支", () => {
  it("ctx 无 get 时用 ctx.sessions；ctx.get('sessions') 返回 undefined 时回退 ctx.sessions；两者都没有返回 undefined", () => {
    const sessions = { retain: vi.fn() } as unknown as SpectateSessionsLike;
    const noGet = { slots: makeSlots().slots, sessions, get: undefined } as unknown as SpectateClientContext;
    expect(resolveSessions(noGet)).toBe(sessions);

    const get = vi.fn(() => undefined);
    const getMisses = { slots: makeSlots().slots, sessions, get } as unknown as SpectateClientContext;
    expect(resolveSessions(getMisses)).toBe(sessions);
    expect(get).toHaveBeenCalledWith("sessions");

    const neither = { slots: makeSlots().slots } as unknown as SpectateClientContext;
    expect(resolveSessions(neither)).toBeUndefined();
  });
});


describe("SidebarRailView bound session switcher and NewNoteForm double-click guard", () => {
  it("bound state 顶部极简窄条可展开会话列表切换会话并刷新上下文", async () => {
    const m = makeRailMocks();
    m.getContext.mockImplementation(async (uid: string) => ({ ...railContext, sessionUid: uid, sessionTitle: uid === "ses_2" ? "方案评审" : "周报整理" }));
    const store = createSidebarRailStore(m as unknown as RailClient);
    const { container } = render(<SidebarRailView store={store} listSessionOptions={vi.fn(async () => [OPTION_1, OPTION_2])} />);
    await act(async () => { await store.setSessionUid("ses_1"); });
    const scopeBtn = await waitFor(() => {
      const b = container.querySelector(".sfr-scope-button") as HTMLButtonElement | null;
      expect(b).toBeTruthy();
      return b!;
    });
    expect(scopeBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(scopeBtn);
    await waitFor(() => expect(container.querySelectorAll(".sfr-session-option").length).toBe(2));
    const options = Array.from(container.querySelectorAll(".sfr-session-option")) as HTMLButtonElement[];
    fireEvent.click(options[1]!);
    await waitFor(() => expect(store.getState().sessionUid).toBe("ses_2"));
    await waitFor(() => expect(store.getState().context?.sessionTitle).toBe("方案评审"));
    await waitFor(() => expect((m.getContext as any).mock.calls.filter((c: unknown[]) => c[0] === "ses_2").length).toBeGreaterThanOrEqual(1));
  });

  it("快速新建便签：停输自动创建只提交一次请求，创建在途重复触发仍只建一条且保存后保留草稿续写同一条", async () => {
    const m = makeRailMocks();
    m.getContext.mockImplementation(async (uid: string) => ({ ...railContext, sessionUid: uid }));
    let releaseCreate!: (v: unknown) => void;
    (m as any).createNote = vi.fn(() => new Promise(resolve => { releaseCreate = resolve; }));
    (m as any).updateNote = vi.fn(async (noteId: string, input: { baseRevision: number; patch: Record<string, unknown> }) => ({
      ...railNote(), ...input.patch, noteId, baseRevision: input.baseRevision + 1,
    }));
    const store = createSidebarRailStore(m as unknown as RailClient);
    render(<SidebarRailView store={store} />);
    await act(async () => { await store.setSessionUid("ses_1"); });
    fireEvent.click(await screen.findByRole("button", { name: /^提示词便签/ }));
    fireEvent.click(await screen.findByTestId("notes-composer-toggle"));
    const input = await screen.findByLabelText("记一条便签") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "连点只建一条" } });
    // 用户已选自动保存：不再有「保存便签」按钮；停止输入约 700ms 自动发起且只发起一次创建。
    expect(screen.queryByRole("button", { name: "保存便签" })).toBeNull();
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    await waitFor(() => expect((m as any).createNote).toHaveBeenCalledTimes(1));
    // 创建在途：如实显示「正在保存…」，输入框不禁用不抢焦点；反复失焦/收起/展开等重复触发也不会再发第二个创建请求。
    expect(screen.getByText("正在保存…")).toBeTruthy();
    expect(input.disabled).toBe(false);
    fireEvent.blur(input, { relatedTarget: document.body });
    fireEvent.click(screen.getByTestId("notes-composer-collapse"));
    fireEvent.click(screen.getByTestId("notes-composer-toggle"));
    fireEvent.click(screen.getByTestId("notes-composer-collapse"));
    fireEvent.click(screen.getByTestId("notes-composer-toggle"));
    expect((m as any).createNote).toHaveBeenCalledTimes(1);
    await act(async () => {
      releaseCreate({ noteId: "n-1", sessionUid: "ses_1", projectId: "p1", title: "连点只建一条", body: "连点只建一条", color: "yellow", pinned: false, done: false, shareWithBot: false, libraryItemId: null, librarySync: null, baseRevision: 1, deletedAt: null, lastSentAt: null, lastSentStatus: null, createdAt: "2026-12-27T00:00:00Z", updatedAt: "2026-12-27T00:00:00Z", sourceSessionTitle: null });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect((m as any).createNote).toHaveBeenCalledTimes(1);
    // 保存成功后不清空草稿，而是绑定同一条便签；继续输入自动更新它，不会重复新建。
    expect(await screen.findByText("已保存到便签")).toBeTruthy();
    expect(screen.getByRole("button", { name: "继续新建" })).toBeTruthy();
    expect(screen.getByText("后续输入保存到同一条便签。")).toBeTruthy();
    expect((screen.getByLabelText("记一条便签") as HTMLTextAreaElement).value).toBe("连点只建一条");
    fireEvent.change(screen.getByLabelText("记一条便签"), { target: { value: "连点只建一条续写" } });
    await waitFor(() => expect((m as any).updateNote).toHaveBeenCalledWith("n-1", {
      baseRevision: 1,
      patch: { title: "连点只建一条续写", body: "连点只建一条续写", tags: [], color: "yellow", crossProject: false },
    }));
    expect((m as any).createNote).toHaveBeenCalledTimes(1);
    expect((m as any).updateNote).toHaveBeenCalledTimes(1);
  });
});
