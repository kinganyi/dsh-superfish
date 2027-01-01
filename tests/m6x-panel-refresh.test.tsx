// @vitest-environment jsdom
/**
 * m6x-panel-refresh — 「项目会话」Sessions.refreshRosterManually 定向回归
 * (delegation_ref=tree-e27239807914b8c0/p2-fix-panels-notice@v1)。
 *
 * 背景：Sessions 的名册提示 state 是 `const [notice, announce] = useState('')`（panels.tsx:558），
 * `setNotice` 只在子组件 `BindSessions` 内部定义。`refreshRosterManually` 误调 `setNotice`
 * 会在点击「刷新名册」时抛 ReferenceError，既不刷新名册也不给提示。
 *
 * 本套件通过真实挂载 `panels['项目会话']`（配合真实 useCommand / useLoad 与受控 patch）
 * 锁定以下行为，且全程不改 Feedback API、不改失败文案与 /ask 语义：
 *  1. 刷新成功：以服务端整表 patch 更新名册行与数量，内联 role=status 显示真实数量成功文案；
 *  2. 首次刷新失败：保留原有名册行，不调用 patch 冒充新名册，不显示成功文案，原失败文案逐字保留；
 *  3. 失败后再次点击成功：点击即清旧失败文案，成功后失败文案消失、显示成功文案与新名册；
 *  4. 全程不额外调用 pushOutcomeAsk 或 bindProjectSessions，也不发出 /ask 或任何非 GET 写请求。
 */
import { useState } from "react";
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { panels } from "../src/client/stage-n1/project-follow/panels.tsx";
import { useCommand, useLoad, type ProjectData, type Workspace } from "../src/client/stage-n1/project-follow/common.tsx";
import type {
  N1BotOption,
  N1DeviceGroup,
  N1ProjectDetail,
  N1ProjectSettings,
  N1SessionBinding,
  StageN1ProjectApiClient,
} from "../src/shared/stage-n1-contracts.ts";

configure({ asyncUtilTimeout: 8000 });

const NOW = "2026-12-31T14:00:00.000Z";
const PROJECT_ID = "p-roster-refresh";
const FAIL_TEXT = "刷新项目会话名册失败，请稍后重试。";
const SUCCESS_3_TEXT = "已刷新项目会话名册（3 个会话）。";

const PROJECT: N1ProjectDetail = {
  id: PROJECT_ID,
  key: "roster-refresh",
  name: "名册刷新项目",
  description: "",
  archived: false,
  updatedAt: NOW,
  sessionCount: 2,
  outcomeCounts: { pending: 0, running: 0, review: 0, blocked: 0, done: 0 },
  rootPaths: [],
  goalContent: null,
  goalVersion: 1,
  streams: [],
};

const SETTINGS: N1ProjectSettings = { managerSessionUid: null, maxNudgeRounds: 2 };

const BOTS: N1BotOption[] = [
  { botId: "bot-1", name: "伙伴一", description: null, avatarUrl: null },
];

const CATALOG: N1DeviceGroup[] = [
  {
    group: "local",
    deviceId: null,
    label: "本设备",
    online: true,
    executors: [{ kind: "dsh", label: "原生", models: ["对话一号"], available: true, deliveryReady: true }],
  },
];

function binding(uid: string, name: string, over: Partial<N1SessionBinding> = {}): N1SessionBinding {
  return {
    sessionUid: uid,
    hostSessionId: `host-${uid}`,
    name,
    status: "idle",
    botId: null,
    botName: null,
    roleKey: "worker",
    roleLabel: "执行成员",
    roleTitle: "执行成员",
    streamId: null,
    streamName: null,
    locationGroup: "local",
    deviceId: null,
    executorKind: "dsh",
    executorModel: "对话一号",
    shareRule: "confirm_each",
    membershipId: `m-${uid}`,
    ...over,
  };
}

const INITIAL_SESSIONS: N1SessionBinding[] = [
  binding("s-pm", "统筹甲", { roleKey: "pm", roleLabel: "项目经理", roleTitle: "项目经理", botId: null }),
  binding("s-work", "执行乙"),
];

interface HttpCall {
  readonly method: string;
  readonly url: string;
}

let httpCalls: HttpCall[] = [];

function installFetchGuard(): void {
  httpCalls = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    httpCalls.push({ method, url });
    const payload = { ok: false, data: null, error: { code: "TEST_UNHANDLED", message: `unhandled ${method} ${url}` }, meta: { ts: NOW, durationMs: 0 } };
    return {
      ok: false,
      status: 404,
      text: async () => JSON.stringify(payload),
      json: async () => payload,
    } as unknown as Response;
  }));
}

function makeClient(listImpl: (projectId: string) => Promise<N1SessionBinding[]>) {
  const listProjectSessions = vi.fn(listImpl);
  const pushOutcomeAsk = vi.fn(async () => {
    throw new Error("pushOutcomeAsk must not be called during roster refresh");
  });
  const bindProjectSessions = vi.fn(async () => {
    throw new Error("bindProjectSessions must not be called during roster refresh");
  });
  const client = {
    listProjectSessions,
    getExecutorCatalog: vi.fn(async () => CATALOG),
    pushOutcomeAsk,
    bindProjectSessions,
    unbindProjectSession: vi.fn(async () => ({ unbound: true })),
    updateProjectSession: vi.fn(),
    listCandidateSessions: vi.fn(async () => []),
    listBots: vi.fn(async () => BOTS),
  } as unknown as StageN1ProjectApiClient;
  return { client, listProjectSessions, pushOutcomeAsk, bindProjectSessions };
}

/** 与 FieldSessionsPanel / project-follow 相同的宿主形态：真实 useCommand + 受控 data.patch。 */
function SessionsHarness({ client, initialSessions }: { client: StageN1ProjectApiClient; initialSessions: N1SessionBinding[] }) {
  const [data, setData] = useState<ProjectData>({
    project: PROJECT,
    sessions: initialSessions,
    settings: SETTINGS,
    outcomes: [],
  });
  const command = useCommand();
  const bots = useLoad<N1BotOption[]>(() => Promise.resolve(BOTS), "伙伴");
  const workspace: Workspace = {
    client,
    data,
    patch: (next) => setData(prev => ({ ...prev, ...next })),
    busy: command.busy,
    run: command.run,
  };
  const SessionsPanel = panels["项目会话"];
  return (
    <div>
      {command.alert}
      <SessionsPanel {...workspace} bots={bots} />
    </div>
  );
}

function renderSessions(client: StageN1ProjectApiClient, initial: N1SessionBinding[] = INITIAL_SESSIONS) {
  return render(<SessionsHarness client={client} initialSessions={initial} />);
}

/** Sessions 自己的内联提示位：<section className="pf-board-editor">{notice && <span role="status">…</span>}。 */
function inlineNotice(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".pf-board-editor > span[role='status']");
}

function rosterRows(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".pf-roster-row"));
}

function rosterNames(): string[] {
  return rosterRows().map((row) => row.querySelector(".pf-roster-name")?.textContent ?? "");
}

function refreshButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "刷新名册" }) as HTMLButtonElement;
}

/** 每次刷新只允许整表 GET（在 client mock 上），绝不触发推送追问 /ask 或绑定写请求。 */
function expectNoForbiddenSideEffects(pushOutcomeAsk: ReturnType<typeof vi.fn>, bindProjectSessions: ReturnType<typeof vi.fn>): void {
  expect(pushOutcomeAsk).not.toHaveBeenCalled();
  expect(bindProjectSessions).not.toHaveBeenCalled();
  expect(httpCalls.filter((c) => c.method !== "GET"), "roster refresh must not issue HTTP write requests").toEqual([]);
  expect(httpCalls.filter((c) => c.url.includes("/ask")), "roster refresh must never hit /ask").toEqual([]);
  expect(document.querySelector(".sf-feedback-stack .sf-feedback"), "roster refresh must not push Feedback cards").toBeNull();
}

beforeEach(() => {
  installFetchGuard();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("项目会话 · 手动刷新名册（refreshRosterManually 使用 Sessions 的 announce）", () => {
  it("刷新成功：整表 patch 更新名册行，内联 role=status 如实显示服务端真实数量，不碰推送/绑定", async () => {
    const next = [
      binding("s-pm", "统筹甲", { roleKey: "pm", roleLabel: "项目经理", roleTitle: "项目经理" }),
      binding("s-work", "执行乙"),
      binding("s-new", "新增丙"),
    ];
    const { client, listProjectSessions, pushOutcomeAsk, bindProjectSessions } = makeClient(async (pid) => {
      expect(pid).toBe(PROJECT_ID);
      return next;
    });
    renderSessions(client);

    const roster = screen.getByRole("list", { name: "本现场会话归属" });
    await waitFor(() => expect(rosterNames()).toEqual(["统筹甲", "执行乙"]));
    expect(within(roster).getAllByRole("listitem")).toHaveLength(2);
    expect(inlineNotice()).toBeNull();

    fireEvent.click(refreshButton());

    await waitFor(() => expect(inlineNotice()?.textContent).toBe(SUCCESS_3_TEXT));
    expect(listProjectSessions).toHaveBeenCalledTimes(1);
    expect(listProjectSessions).toHaveBeenCalledWith(PROJECT_ID);
    expect(rosterNames()).toEqual(["统筹甲", "执行乙", "新增丙"]);
    expect(within(roster).getAllByRole("listitem")).toHaveLength(3);
    expect(inlineNotice()?.classList.contains("pf-hint")).toBe(true);
    expect(document.querySelector(".pf-board-title .pf-hint")?.textContent).toContain("活跃绑定 3 个会话");
    expect(screen.queryByText(FAIL_TEXT)).toBeNull();
    expectNoForbiddenSideEffects(pushOutcomeAsk, bindProjectSessions);
  });

  it("首次失败：保留原有名册行与 patch 前数据，如实显示原失败文案，绝不显示成功文案", async () => {
    const { client, listProjectSessions, pushOutcomeAsk, bindProjectSessions } = makeClient(async () => {
      throw new Error("名册服务暂时不可用");
    });
    renderSessions(client);

    await screen.findByRole("button", { name: "保存会话设置" });
    await waitFor(() => expect(rosterNames()).toEqual(["统筹甲", "执行乙"]));

    fireEvent.click(refreshButton());

    await waitFor(() => expect(inlineNotice()?.textContent).toBe(FAIL_TEXT));
    expect(listProjectSessions).toHaveBeenCalledTimes(1);
    expect(inlineNotice()?.getAttribute("role")).toBe("status");
    expect(inlineNotice()?.textContent).toBe("刷新项目会话名册失败，请稍后重试。");
    // 旧行原样保留（未 patch 假空表、未移除任何行）
    expect(rosterNames()).toEqual(["统筹甲", "执行乙"]);
    expect(within(screen.getByRole("list", { name: "本现场会话归属" })).getAllByRole("listitem")).toHaveLength(2);
    // 不显示成功文案，也不自动重试或冒报 command.alert 吞掉内联提示
    expect(screen.queryByText(/已刷新项目会话名册/)).toBeNull();
    expect(screen.queryByText(/已更新项目会话/)).toBeNull();
    // 失败后可再次点击重试（busy 已释放）
    await waitFor(() => expect(refreshButton().disabled).toBe(false));
    expectNoForbiddenSideEffects(pushOutcomeAsk, bindProjectSessions);
  });

  it("首次失败再点成功：点击即清旧失败文案，成功后失败文案消失并显示真实数量与新名册", async () => {
    const fresh = [binding("s-pm", "统筹甲·新名册", { roleKey: "pm", roleLabel: "项目经理", roleTitle: "项目经理" })];
    let releaseSecond: ((rows: N1SessionBinding[]) => void) | null = null;
    let listAttempts = 0;
    const { client, listProjectSessions, pushOutcomeAsk, bindProjectSessions } = makeClient(async () => {
      listAttempts++;
      if (listAttempts === 1) throw new Error("首次读取失败");
      return new Promise<N1SessionBinding[]>((resolve) => { releaseSecond = resolve; });
    });
    renderSessions(client);

    await screen.findByRole("button", { name: "保存会话设置" });
    await waitFor(() => expect(rosterNames()).toEqual(["统筹甲", "执行乙"]));

    // 第一次点击：失败
    fireEvent.click(refreshButton());
    await waitFor(() => expect(inlineNotice()?.textContent).toBe(FAIL_TEXT));
    expect(rosterNames()).toEqual(["统筹甲", "执行乙"]);

    // 第二次点击：请求尚未返回时旧失败文案已被清掉，且不会提前报成功
    await waitFor(() => expect(refreshButton().disabled).toBe(false));
    fireEvent.click(refreshButton());
    expect(listProjectSessions).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(inlineNotice()).toBeNull());
    expect(screen.queryByText(FAIL_TEXT)).toBeNull();
    expect(screen.queryByText(/已刷新项目会话名册/)).toBeNull();

    // 第二次请求真实成功返回：失败文案不再出现，成功文案带真实数量 1
    releaseSecond!(fresh);
    const expectedOk = "已刷新项目会话名册（1 个会话）。";
    await waitFor(() => expect(inlineNotice()?.textContent).toBe(expectedOk));
    expect(screen.queryByText(FAIL_TEXT)).toBeNull();
    expect(screen.queryByText("刷新项目会话名册失败，请稍后重试。")).toBeNull();
    expect(rosterNames()).toEqual(["统筹甲·新名册"]);
    expect(listProjectSessions).toHaveBeenCalledTimes(2);
    expectNoForbiddenSideEffects(pushOutcomeAsk, bindProjectSessions);
  });

  it("成功→失败→成功连续操作全程零 pushOutcomeAsk / bindProjectSessions / /ask 副作用", async () => {
    const responses: Array<() => Promise<N1SessionBinding[]>> = [
      async () => [INITIAL_SESSIONS[0]!, INITIAL_SESSIONS[1]!],
      async () => { throw new Error("第二次失败"); },
      async () => INITIAL_SESSIONS.slice(0, 1),
    ];
    const { client, listProjectSessions: listSpy, pushOutcomeAsk, bindProjectSessions } = makeClient(async () => {
      const next = responses.shift();
      if (!next) throw new Error("unexpected extra listProjectSessions call");
      return next();
    });
    renderSessions(client);

    await screen.findByRole("button", { name: "保存会话设置" });
    for (const expected of [
      SUCCESS_3_TEXT.replace("3 个", "2 个"),
      FAIL_TEXT,
      "已刷新项目会话名册（1 个会话）。",
    ]) {
      await waitFor(() => expect(refreshButton().disabled).toBe(false));
      fireEvent.click(refreshButton());
      await waitFor(() => expect(inlineNotice()?.textContent).toBe(expected));
      expectNoForbiddenSideEffects(pushOutcomeAsk, bindProjectSessions);
    }
    expect(listSpy).toHaveBeenCalledTimes(3);
  });
});
