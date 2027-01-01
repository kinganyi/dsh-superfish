// @vitest-environment jsdom
/**
 * m6x-field · 现场 / 作品域定向回归（p1-field@v1）。
 *
 * 覆盖（正例 + 失败反例，全部走真实组件与真实 fetch 路由形状）：
 *  - 左上角标题空间切换器：外置胶囊行撤销、搜索/回车切换、行内真实重命名（PATCH 成功 / 失败留草稿）、
 *    归档/恢复分组、新建入口、未保存草稿切换确认；
 *  - 项目设置真子页：左列 6 项、右侧只渲染当前子页、草稿跨子页保留、滚动静默归零、深链落点；
 *  - 花名册 / 会话归属：活跃与已归档历史绑定分组、整表重取含空表、迟到旧响应不覆盖、解绑后以服务端空表为准；
 *  - 目标进度与关键成果抽屉：主副口径分开标注、标题取目标文档、当前 KR 排除 retired/legacy、历史默认折叠、
 *    深链自动展开、fallback 不混算、专用细轨 CSS 不回退成巨大蓝块；
 *  - 插画切边：现场背景方案 A（全幅柔光 + 径向遮罩，无右上硬切）与空态 / 作品页母版比例不裁切；
 *  - 短消息：独立 Feedback 浮层、成功可关闭、错误保留且 tone 正确、切空间清旧消息；
 *  - 成果需求内核：真实创建后关叉/切项目再开不重复创建，回执重试只走 /ask 不二次创建。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FieldSpacePage } from "../src/client/field/index.ts";
import { FIELD_CSS } from "../src/client/field/styles.ts";
import { WorksPage } from "../src/client/works/index.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { makeBackend } from "./soul-s1-mock-backend.ts";

configure({ asyncUtilTimeout: 8000 });

const NOW = "2026-12-30T08:00:00.000Z";
const LAST_SPACE_KEY = "sf.field.lastSpaceKey";

function binding(over: Record<string, any>): any {
  return {
    hostSessionId: "host-" + over.sessionUid, status: "idle", botId: null, botName: null,
    roleKey: "worker", roleLabel: "执行成员", roleTitle: "执行成员", streamId: null, streamName: null,
    locationGroup: "local", deviceId: null, executorKind: "dsh", executorModel: "对话一号",
    shareRule: "confirm_each", membershipId: "m-" + over.sessionUid, ...over,
  };
}

function makeOutcome(projectId: string, id: string, name: string): any {
  return {
    id, projectId, name, spec: "需求说明", status: "review", teamSessionUids: [],
    versions: [{
      id: `${id}-v1`, groupId: `${id}-g1`, versionLabel: "第 1 版", kind: "image", title: name, uri: "",
      summary: "第一版说明", bySessionUid: null, byHostSessionId: null, byBotName: null, createdAt: NOW,
    }],
    events: [{
      id: `${id}-e1`, outcomeId: id, kind: "requirement", text: `${name}：需求说明`, timecodeSec: null,
      isRevision: null, targetSessionUids: [], targetLabels: [], deliveryId: null, createdAt: NOW,
    }],
    deliveryCount: 1, nudgeCount: 0, maxNudgeRounds: 2, blockReason: null, progressNote: null, updatedAt: NOW,
  };
}

function kr(krId: string, title: string, lifecycle: string, over: Record<string, any> = {}): any {
  return {
    krId, title, deliverable: "交付物", visibleOutcome: "可见成果", acceptance: "验收标准",
    lifecycle, status: "pending", version: 1, requiredKinds: ["link"], validDeliveryCount: 0,
    pendingDeliveryCount: 0, dueAt: null, ownerBotName: null, latestDeliveryAt: null, achievedAt: null, ...over,
  };
}

const json = (status: number, payload: unknown): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  }) as unknown as Response;
const ok = (data: unknown, status = 200) =>
  json(status, { ok: true, data, error: null, meta: { ts: NOW, durationMs: 1 } });
const fail = (status: number, code: string, message: string) =>
  json(status, { ok: false, data: null, error: { code, message }, meta: { ts: NOW, durationMs: 1 } });

interface SpaceState {
  id: string; key: string; name: string; archived: boolean; goal: string; progress: any | null;
  outcomes: any[]; sessions: any[]; settings: any; keyResults: any[]; streams: any[];
}

function freshSpaces(): SpaceState[] {
  return [
    {
      id: "p-a", key: "ka", name: "晨光短片", archived: false,
      goal: "# 晨光总目标\n把第一季主视觉做完", progress: { state: "in_progress", label: "进行中", fraction: 0.6, totalLeaves: 10, doneLeaves: 9 },
      outcomes: [makeOutcome("p-a", "out-a1", "晨光主视觉")],
      sessions: [
        binding({ sessionUid: "s-pm", hostSessionId: "host-pm", name: "统筹间", botId: "bot-pm", botName: "制片", roleKey: "pm", roleLabel: "项目经理", roleTitle: "项目经理" }),
        binding({ sessionUid: "s-work", hostSessionId: "host-work", name: "画面组", botId: "bot-work", botName: "视觉伙伴", roleKey: "worker", streamId: "st-a", streamName: "画面分组" }),
        binding({ sessionUid: "s-old", hostSessionId: "host-old", name: "旧统筹间", botId: "bot-pm", botName: "制片", roleKey: "worker", status: "archived" }),
      ],
      settings: { managerSessionUid: "s-pm", maxNudgeRounds: 2 },
      keyResults: [
        kr("kr-active", "当前目标A", "active"),
        kr("kr-done", "当前目标B", "achieved"),
        kr("kr-ret1", "已退役目标1", "retired"),
        kr("kr-ret2", "已退役目标2", "retired"),
        kr("kr-leg1", "历史未评审目标", "legacy_unreviewed"),
      ],
      streams: [{ streamId: "st-a", name: "画面分组", status: "active" }, { streamId: "st-old", name: "旧分组", status: "archived" }],
    },
    {
      id: "p-b", key: "kb", name: "夜航海报", archived: false, goal: "夜航海报的目标",
      progress: null, outcomes: [], sessions: [], settings: { managerSessionUid: null, maxNudgeRounds: 2 },
      keyResults: [], streams: [],
    },
    {
      id: "p-arch", key: "kc", name: "归档项目", archived: true, goal: "已归档现场的目标",
      progress: null, outcomes: [], sessions: [], settings: { managerSessionUid: null, maxNudgeRounds: 2 },
      keyResults: [], streams: [],
    },
  ];
}

function makeMock() {
  const spaces = freshSpaces();
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const flags: {
    failRename: boolean; failArchive: boolean; failCreate: boolean; failSettings: boolean;
    initialReceipt: boolean; sessionsOverride: any[] | undefined;
    sessionSources: Array<() => Promise<Response>>; classicListIds: string[] | undefined;
    initialReceiptBuilder: ((team: string[]) => any) | null;
    askModes: Array<"running" | "queued" | "failed" | "error">;
    /** 慢 ask 闸门：非空时 /ask 响应先等该 Promise 落定再返回（模拟真实网络在途）。 */
    askHold: Promise<void> | null;
  } = {
    failRename: false, failArchive: false, failCreate: false, failSettings: false,
    initialReceipt: false, sessionsOverride: undefined, sessionSources: [], classicListIds: undefined,
    initialReceiptBuilder: null,
    askModes: [],
    askHold: null,
  };
  let outSeq = 0;
  const counts = (sp: SpaceState) => {
    const c: Record<string, number> = { pending: 0, running: 0, review: 0, blocked: 0, done: 0 };
    for (const o of sp.outcomes) c[o.status] = (c[o.status] ?? 0) + 1;
    return c;
  };
  const n1Summary = (sp: SpaceState) => ({
    id: sp.id, key: sp.key, name: sp.name, description: "", archived: sp.archived, updatedAt: NOW,
    sessionCount: sp.sessions.filter((s) => s.status !== "archived").length, outcomeCounts: counts(sp),
  });
  const n1Detail = (sp: SpaceState) => ({
    ...n1Summary(sp), rootPaths: [], goalContent: sp.goal, goalVersion: 1, streams: sp.streams,
  });
  const classicRow = (sp: SpaceState) => ({
    projectId: sp.id, key: sp.key, name: sp.name, description: "", status: sp.archived ? "archived" : "active",
    progress: sp.progress,
  });
  const classicDetail = (sp: SpaceState) => ({
    project: { projectId: sp.id, key: sp.key, name: sp.name },
    keyResults: sp.keyResults, streams: sp.streams, progress: sp.progress,
    status: sp.archived ? "archived" : "active", docs: [], sessions: [], timelines: [], presence: [], scopeOverlaps: [],
  });
  const bots = [
    { botId: "bot-pm", name: "制片", description: null, avatarUrl: null },
    { botId: "bot-work", name: "视觉伙伴", description: null, avatarUrl: null },
  ];
  const findSpace = (idOrKey: string): SpaceState | undefined => spaces.find((s) => s.id === idOrKey || s.key === idOrKey);
  const viewOf = (deliveryId: string): any => {
    for (const sp of spaces) for (const o of sp.outcomes) for (const v of o.versions) {
      if (v.id === deliveryId) {
        return {
          deliveryId, outcomeId: o.id, outcomeName: o.name, groupId: v.groupId, versionLabel: v.versionLabel,
          kind: "image", title: v.title, summary: v.summary, createdAt: NOW, byBotName: "视觉伙伴",
          bySessionUid: "s-work", accepted: false, acceptedVersionId: null, snapshot: null, drift: null,
          preview: { kind: "image", url: `/superfish/api/n1/file?deliveryId=${deliveryId}` }, annotations: [],
        };
      }
    }
    return null;
  };
  const fetchMock = vi.fn(async (input: any, init: any = {}) => {
    const raw = typeof input === "string" ? input : String(input?.url ?? input);
    const u = new URL(raw, "http://localhost");
    const path = u.pathname;
    const method = String(init?.method ?? "GET").toUpperCase();
    let body: any;
    if (typeof init?.body === "string") {
      try { body = JSON.parse(init.body); } catch { body = undefined; }
    }
    calls.push({ method, path, body });
    const seg = path.replace(/^\/superfish\/api/, "").split("/").filter(Boolean).map(decodeURIComponent);
    const [a, b, c, d, e] = seg;
    if (a === "n1" && b === "bots" && c === "options" && method === "GET") return ok(bots);
    if (a === "n1" && b === "executor-catalog" && method === "GET") {
      return ok([{ group: "local", deviceId: null, label: "本设备", online: true, executors: [{ kind: "dsh", label: "原生", models: ["对话一号"], available: true }] }]);
    }
    if (a === "n1" && b === "projects" && seg.length === 2) {
      if (method === "GET") return ok(spaces.map(n1Summary));
      if (method === "POST") {
        const name = String(body?.name ?? "").trim();
        if (!name) return fail(400, "INVALID_INPUT", "请填写现场名称");
        const sp: SpaceState = {
          id: `p-new-${++outSeq}`, key: `k-new-${outSeq}`, name, archived: false,
          goal: typeof body?.goal === "string" ? body.goal : "", progress: null, outcomes: [], sessions: [],
          settings: { managerSessionUid: null, maxNudgeRounds: 2 }, keyResults: [], streams: [],
        };
        spaces.push(sp);
        return ok(n1Detail(sp));
      }
    }
    if (a === "n1" && b === "projects" && c) {
      const sp = findSpace(c);
      if (!sp) return fail(404, "PROJECT_NOT_FOUND", "现场不存在");
      if (seg.length === 3 && method === "GET") return ok(n1Detail(sp));
      if (seg.length === 3 && method === "PATCH") {
        if (flags.failRename) return fail(500, "MOCK_RENAME_FAIL", "现场改名暂时失败");
        const name = String(body?.name ?? "").trim();
        if (!name) return fail(400, "INVALID_INPUT", "请填写现场名称");
        sp.name = name;
        return ok(n1Detail(sp));
      }
      if (d === "archive" && method === "POST") {
        if (flags.failArchive) return fail(500, "MOCK_ARCHIVE_FAIL", "归档操作暂时失败");
        sp.archived = Boolean(body?.archived);
        return ok({ archived: sp.archived });
      }
      if (d === "goal" && method === "PUT") {
        sp.goal = String(body?.content ?? "").trim();
        return ok({ version: 2 });
      }
      if (d === "outcomes" && method === "GET") return ok(sp.outcomes);
      if (d === "outcomes" && method === "POST") {
        if (flags.failCreate) return fail(500, "MOCK_CREATE_FAIL", "成果需求保存暂时失败");
        const name = String(body?.name ?? "").trim();
        const spec = String(body?.spec ?? "").trim();
        if (!name || !spec) return fail(400, "INVALID_INPUT", "请填写有效内容");
        const team: string[] = Array.isArray(body?.teamSessionUids) ? body.teamSessionUids : [];
        const id = `out-new-${++outSeq}`;
        const created: any = {
          id, projectId: sp.id, name, spec, status: "pending", teamSessionUids: team, versions: [],
          events: [{
            id: `ev-new-${outSeq}`, outcomeId: id, kind: "requirement", text: `${name}：${spec}`, timecodeSec: null,
            isRevision: null, targetSessionUids: team, targetLabels: [], deliveryId: null, createdAt: NOW,
          }],
          deliveryCount: 0, nudgeCount: 0, maxNudgeRounds: sp.settings.maxNudgeRounds, blockReason: null,
          progressNote: null, updatedAt: NOW,
        };
        sp.outcomes.unshift(created);
        if (flags.initialReceiptBuilder) {
          created.initialReceipt = flags.initialReceiptBuilder(team);
        } else if (flags.initialReceipt && team.length > 0) {
          created.initialReceipt = {
            requestedCount: team.length, confirmedRunningCount: team.length, queuedUnconfirmedCount: 0, failedCount: 0,
            perSession: team.map((uid) => ({ sessionUid: uid, status: "running", message: "已开始处理" })),
            honestSummary: `${team.length} 个已确认开跑`,
          };
        }
        return ok(created);
      }
      if (d === "sessions" && seg.length === 4 && method === "GET") {
        if (flags.sessionSources.length > 0) return await flags.sessionSources.shift()!();
        return ok(flags.sessionsOverride !== undefined ? flags.sessionsOverride : sp.sessions);
      }
      if (d === "sessions" && e && method === "PATCH") {
        const session = sp.sessions.find((s) => s.sessionUid === e);
        if (!session) return fail(404, "MEMBERSHIP_NOT_FOUND", "会话不存在");
        if (body?.role === "pm") {
          const otherPm = sp.sessions.find((s) => s.roleKey === "pm" && s.sessionUid !== e);
          if (otherPm && !body?.confirmPmHandover) return fail(409, "PM_HANDOVER_CONFIRM_REQUIRED", "该现场已有项目经理，交接需要确认");
          if (otherPm) { otherPm.roleKey = "worker"; otherPm.roleLabel = "执行成员"; otherPm.roleTitle = "执行成员"; }
          session.roleKey = "pm"; session.roleLabel = "项目经理"; session.roleTitle = "项目经理";
        } else if (body?.role === "leader") {
          const stream = sp.streams.find((s) => s.streamId === body?.streamId && s.status === "active");
          if (!stream) return fail(400, "STREAM_NOT_FOUND", "所选分组不存在或已归档");
          session.roleKey = "leader"; session.roleLabel = "负责人"; session.roleTitle = "负责人";
          session.streamId = stream.streamId; session.streamName = stream.name;
        } else if (body?.role === "worker") {
          session.roleKey = "worker"; session.roleLabel = "执行成员"; session.roleTitle = "执行成员";
        }
        return ok(session);
      }
      if (d === "sessions" && e && method === "DELETE") {
        const idx = sp.sessions.findIndex((s) => s.sessionUid === e);
        if (idx < 0) return fail(404, "MEMBERSHIP_NOT_FOUND", "会话不存在");
        sp.sessions.splice(idx, 1);
        return ok({ unbound: true });
      }
      if (d === "sessions" && seg.length === 4 && method === "POST") return ok(sp.sessions);
      if (d === "session-candidates" && method === "GET") return ok([]);
      if (d === "settings" && seg.length === 4 && method === "GET") return ok(sp.settings);
      if (d === "settings" && seg.length === 4 && method === "PUT") {
        if (flags.failSettings) return fail(500, "MOCK_SETTINGS_FAIL", "参数保存暂时失败");
        sp.settings = { managerSessionUid: body?.managerSessionUid ?? null, maxNudgeRounds: body?.maxNudgeRounds };
        return ok(sp.settings);
      }
      if (d === "artifact-versions" && method === "GET") return ok({ outcomes: [] });
      if (d === "artifact-view" && e && method === "GET") {
        const view = viewOf(e);
        return view ? ok(view) : fail(404, "DELIVERY_NOT_FOUND", "交付版本不存在");
      }
    }
    if (a === "n1" && b === "outcomes" && c && d === "ask" && method === "POST") {
      let found: any = null;
      for (const sp of spaces) { const o = sp.outcomes.find((x) => x.id === c); if (o) { found = o; break; } }
      if (!found) return fail(404, "OUTCOME_NOT_FOUND", "成果不存在");
      const targets: string[] = Array.isArray(body?.targetSessionUids) ? body.targetSessionUids : [];
      const mode = flags.askModes.shift() ?? "running";
      if (flags.askHold) await flags.askHold;
      if (mode === "error") return fail(500, "MOCK_ASK_FAIL", "重新投递暂时失败");
      const receipt = {
        requestedCount: targets.length,
        confirmedRunningCount: mode === "running" ? targets.length : 0,
        queuedUnconfirmedCount: mode === "queued" ? targets.length : 0,
        failedCount: mode === "failed" ? targets.length : 0,
        perSession: targets.map((uid) => ({
          sessionUid: uid,
          status: mode === "failed" ? "failed" : mode === "queued" ? "queued_unconfirmed" : "running",
          message: mode === "failed" ? "重试后仍投递失败" : mode === "queued" ? "已入队，暂未确认开跑" : "重试后已开始处理",
        })),
        honestSummary: mode === "failed" ? `${targets.length} 个投递失败`
          : mode === "queued" ? `${targets.length} 个已入队，暂未确认开跑` : `${targets.length} 个已确认开跑`,
      };
      return ok({ outcome: found, receipt });
    }
    if (a === "projects") {
      if (seg.length === 1 && method === "GET") {
        const list = spaces.filter((sp) => !flags.classicListIds || flags.classicListIds.includes(sp.id));
        return ok(list.map(classicRow));
      }
      if (seg.length >= 2) {
        const sp = findSpace(b);
        if (!sp) return fail(404, "PROJECT_NOT_FOUND", "现场不存在");
        if (seg.length === 2 && method === "GET") return ok(classicDetail(sp));
        if (c === "roster" && method === "GET") return ok({ goalProposals: [], steeringMessages: [], steeringRoom: { roomId: "r1" } });
        if (c === "key-result-proposals" && method === "GET") return ok([]);
        if (c === "steering" && d === "post" && method === "POST") return ok({ deliveryStatus: "pending" });
        return ok({});
      }
    }
    return fail(404, "NOT_FOUND", `未模拟的接口：${method} ${path}`);
  });
  const callsTo = (method: string, path: string) => calls.filter((x) => x.method === method && x.path === path);
  return { spaces, calls, flags, fetchMock, callsTo, findSpace };
}

let mock: ReturnType<typeof makeMock>;

function reducedMotionMatchMedia(query: string): MediaQueryList {
  return {
    matches: /prefers-reduced-motion/i.test(query), media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {},
    dispatchEvent: () => false,
  } as unknown as MediaQueryList;
}

function cssRule(source: string, selector: string): string {
  const start = source.indexOf(`${selector} {`);
  if (start < 0) return "";
  const open = source.indexOf("{", start);
  const close = source.indexOf("}", open);
  return source.slice(open + 1, close);
}

function feedbackEl(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".sf-field-root .sf-feedback");
}

beforeEach(() => {
  clearSuperfishCache();
  window.sessionStorage.clear();
  vi.stubGlobal("matchMedia", reducedMotionMatchMedia);
  mock = makeMock();
  vi.stubGlobal("fetch", mock.fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  clearSuperfishCache();
  window.sessionStorage.clear();
});

async function renderSpace(lastKey = "p-a"): Promise<void> {
  window.sessionStorage.setItem(LAST_SPACE_KEY, lastKey);
  render(<FieldSpacePage />);
  await screen.findByTestId("field-project-title");
  await waitFor(() => expect(screen.getByTestId("field-project-title").textContent.length).toBeGreaterThan(0));
}

function openSpaceMenu(): HTMLElement {
  fireEvent.click(document.getElementById("field-space-title-btn")!);
  return screen.getByTestId("field-space-menu");
}

async function openSettingsTab(): Promise<void> {
  fireEvent.click(document.getElementById("field-tab-settings")!);
  await screen.findByRole("heading", { level: 2, name: "目标文档" });
}

function openSettingsSubpage(id: string): void {
  const btn = document.querySelector<HTMLButtonElement>(`.sf-field-anchor-btn[data-anchor-target="${id}"]`);
  if (!btn) throw new Error(`settings subpage ${id} missing`);
  fireEvent.click(btn);
}

describe("m6x-field · 标题空间切换器（搜索 / 改名 / 归档 / 新建 / 脏草稿确认）", () => {
  it("外置胶囊行已撤销；标题下拉可搜索并回车切换、可打开新建现场；当前项带唯一标题语义", async () => {
    await renderSpace("p-a");
    await screen.findByRole("heading", { level: 2, name: "晨光主视觉" });
    expect(document.querySelector(".sf-field-spaces")).toBeNull();
    expect(document.getElementById("field-space-chip-p-a")).toBeNull();
    expect(screen.getByTestId("field-project-title").textContent).toBe("晨光短片");

    const menu = openSpaceMenu();
    expect(menu.getAttribute("role")).toBe("dialog");
    expect(within(menu).getByRole("button", { name: /进行中（2）/ })).toBeTruthy();
    expect(within(menu).getByRole("button", { name: /已归档（1）/ })).toBeTruthy();
    expect(document.getElementById("field-space-chip-p-a")?.getAttribute("aria-current")).toBe("true");
    expect(document.getElementById("field-space-chip-p-b")).toBeTruthy();
    // 默认「进行中」分段不混入已归档现场。
    expect(document.getElementById("field-space-chip-p-arch")).toBeNull();

    const search = within(menu).getByLabelText("搜索现场") as HTMLInputElement;
    fireEvent.change(search, { target: { value: "夜航" } });
    expect(document.getElementById("field-space-chip-p-b")).toBeTruthy();
    expect(document.getElementById("field-space-chip-p-a")).toBeNull();
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("field-project-title").textContent).toBe("夜航海报"));
    expect(screen.queryByTestId("field-space-menu")).toBeNull();
    // 确实通过标题下拉切到 B 并读取 B 的目标。
    expect(await screen.findByTestId("field-goal-summary")).toBeTruthy();
    expect(screen.getByTestId("field-goal-summary").textContent).toBe("夜航海报的目标");

    const menu2 = openSpaceMenu();
    fireEvent.click(within(menu2).getByRole("button", { name: "新建现场" }));
    expect(screen.queryByTestId("field-space-menu")).toBeNull();
    expect(await screen.findByRole("heading", { name: "新建现场" })).toBeTruthy();
  });

  it("行内重命名走真实 PATCH：成功同步标题/列表/详情；失败行内 role=alert 报错、标题不变且输入保留", async () => {
    await renderSpace("p-a");
    await screen.findByRole("heading", { level: 2, name: "晨光主视觉" });
    let menu = openSpaceMenu();
    fireEvent.click(within(menu).getByRole("button", { name: "重命名 晨光短片" }));
    const input = within(menu).getByLabelText("修改现场名称") as HTMLInputElement;
    expect(input.value).toBe("晨光短片");
    fireEvent.change(input, { target: { value: "晨光短片·新" } });
    fireEvent.click(within(menu).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mock.callsTo("PATCH", "/superfish/api/n1/projects/p-a")).toHaveLength(1));
    expect(mock.callsTo("PATCH", "/superfish/api/n1/projects/p-a")[0]!.body).toEqual({ name: "晨光短片·新" });
    await waitFor(() => expect(screen.getByTestId("field-project-title").textContent).toBe("晨光短片·新"));
    await waitFor(() => expect(feedbackEl()?.textContent || "").toContain("现场名称已更新"));
    expect(mock.findSpace("p-a")!.name).toBe("晨光短片·新");
    expect(document.getElementById("field-space-chip-p-a")?.textContent).toContain("晨光短片·新");

    // 失败反例：服务端 500 时绝不先改标题，错误在行内 role=alert，输入草稿保留可重试。
    mock.flags.failRename = true;
    menu = screen.getByTestId("field-space-menu");
    fireEvent.click(within(menu).getByRole("button", { name: "重命名 晨光短片·新" }));
    const input2 = within(menu).getByLabelText("修改现场名称") as HTMLInputElement;
    fireEvent.change(input2, { target: { value: "会失败的改名" } });
    fireEvent.click(within(menu).getByRole("button", { name: "保存" }));
    const err = await within(menu).findByTestId("field-space-rename-error");
    expect(err.getAttribute("role")).toBe("alert");
    expect(err.textContent).toContain("现场改名暂时失败");
    expect(screen.getByTestId("field-project-title").textContent).toBe("晨光短片·新");
    expect((within(menu).getByLabelText("修改现场名称") as HTMLInputElement).value).toBe("会失败的改名");
    expect(mock.findSpace("p-a")!.name).toBe("晨光短片·新");
    // 失败只走行内报错，不产生新的成功反馈。
    expect(mock.callsTo("PATCH", "/superfish/api/n1/projects/p-a")).toHaveLength(2);
  });

  it("归档/恢复：当前现场归档后仍在原现场并显示「已归档」徽章，下拉已归档分段可恢复", async () => {
    await renderSpace("p-a");
    await screen.findByRole("heading", { level: 2, name: "晨光主视觉" });
    const menu = openSpaceMenu();
    const rowA = () => document.querySelector<HTMLElement>('[data-space-row="p-a"]')!;
    fireEvent.click(within(rowA()).getByRole("button", { name: "归档" }));
    expect(within(rowA()).getByText(/确认归档「晨光短片」/)).toBeTruthy();
    fireEvent.click(within(rowA()).getByRole("button", { name: "确认归档" }));
    await waitFor(() => expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/archive")).toHaveLength(1));
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/archive")[0]!.body).toEqual({ archived: true });
    await waitFor(() => expect(screen.getByTestId("field-project-status-badge").textContent).toBe("已归档"));
    expect(screen.getByTestId("field-project-title").textContent).toBe("晨光短片");
    await waitFor(() => {
      const fb = feedbackEl();
      expect(fb?.textContent || "").toContain("已归档现场「晨光短片」");
      expect(fb?.getAttribute("data-tone")).toBe("ok");
    });

    // 归档项移到「已归档」分段；恢复入口可用。
    fireEvent.click(within(menu).getByRole("button", { name: /已归档（2）/ }));
    expect(document.querySelector('[data-space-row="p-a"]')).toBeTruthy();
    expect(document.querySelector('[data-space-row="p-arch"]')).toBeTruthy();
    fireEvent.click(within(rowA()).getByRole("button", { name: "恢复" }));
    fireEvent.click(within(rowA()).getByRole("button", { name: "确认恢复" }));
    await waitFor(() => expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/archive")).toHaveLength(2));
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/archive")[1]!.body).toEqual({ archived: false });
    await waitFor(() => expect(screen.getByTestId("field-project-status-badge").textContent).toBe("推进中"));
  });

  it("未保存草稿时经标题下拉切换：先弹唯一确认，保留草稿后切走，切回草稿仍在", async () => {
    await renderSpace("p-a");
    await screen.findByRole("heading", { level: 2, name: "晨光主视觉" });
    fireEvent.change(screen.getByLabelText("修改想法"), { target: { value: "还没发出去的修改草稿" } });
    const menu = openSpaceMenu();
    fireEvent.click(document.getElementById("field-space-chip-p-b")!);
    expect(screen.queryByTestId("field-space-menu")).toBeNull();
    const dlg = await screen.findByRole("dialog");
    expect(within(dlg).getByText("还有没提交的草稿")).toBeTruthy();
    expect(screen.getByTestId("field-project-title").textContent).toBe("晨光短片");
    fireEvent.click(within(dlg).getByRole("button", { name: "保留草稿并离开" }));
    await waitFor(() => expect(screen.getByTestId("field-project-title").textContent).toBe("夜航海报"));
    // 切回 A：B 干净，直接切回；A 的草稿仍按空间保留。
    openSpaceMenu();
    fireEvent.click(document.getElementById("field-space-chip-p-a")!);
    await waitFor(() => expect(screen.getByTestId("field-project-title").textContent).toBe("晨光短片"));
    await screen.findByRole("heading", { level: 2, name: "晨光主视觉" });
    expect((screen.getByLabelText("修改想法") as HTMLTextAreaElement).value).toBe("还没发出去的修改草稿");
    expect(menu).toBeTruthy();
  });
});

describe("m6x-field · 项目设置真子页（左列导航 → 右侧只渲染当前子页）", () => {
  it("左列 6 项且任一时刻只有一个子页 section；点会话归属不再出现目标文档；草稿跨子页保留；切换后右栏滚动归零", async () => {
    await renderSpace("p-a");
    await screen.findByRole("heading", { level: 2, name: "晨光主视觉" });
    await openSettingsTab();
    expect(document.querySelector(".sf-field-settings-main")?.getAttribute("data-active-subpage")).toBe("goal");
    const left = Array.from(document.querySelectorAll<HTMLButtonElement>(".sf-field-anchor-btn"));
    expect(left.map((b) => b.textContent)).toEqual(["目标文档", "会话归属", "花名册", "项目状态与参数", "目录与协作", "项目治理"]);
    expect(left.filter((b) => b.getAttribute("data-active") === "true")).toHaveLength(1);
    expect(document.querySelectorAll(".sf-field-settings-main > section.sf-field-block")).toHaveLength(1);
    for (const other of ["sessions", "roster", "params", "collab", "governance"]) {
      expect(document.getElementById(`field-settings-${other}`)).toBeNull();
    }

    // 目标草稿跨子页保留（页面级 localMap），右侧只换子页不整块平铺。
    fireEvent.click(document.getElementById("field-goal-edit-btn")!);
    fireEvent.change(await screen.findByLabelText("编辑目标文档"), { target: { value: "跨子页保留的目标草稿" } });
    openSettingsSubpage("sessions");
    await waitFor(() => expect(document.querySelector(".sf-field-settings-main")?.getAttribute("data-active-subpage")).toBe("sessions"));
    expect(document.getElementById("field-settings-sessions")).toBeTruthy();
    expect(screen.getByTestId("field-sessions-panel")).toBeTruthy();
    expect(document.getElementById("field-settings-goal")).toBeNull();
    expect(screen.queryByRole("heading", { level: 2, name: "目标文档" })).toBeNull();
    expect(screen.queryByRole("button", { name: "编辑目标" })).toBeNull();
    const activeLeft = document.querySelector<HTMLButtonElement>('.sf-field-anchor-btn[data-active="true"]');
    expect(activeLeft?.getAttribute("data-anchor-target")).toBe("sessions");
    expect(activeLeft?.getAttribute("aria-current")).toBe("page");

    // 同一镜头内切子页：右栏滚动归零（旧实现会被父级 effect 拉回旧位置）。
    const body = document.querySelector<HTMLDivElement>('[data-testid="field-body"]')!;
    body.scrollTop = 180;
    openSettingsSubpage("roster");
    await waitFor(() => expect(document.querySelector(".sf-field-settings-main")?.getAttribute("data-active-subpage")).toBe("roster"));
    expect(body.scrollTop).toBe(0);
    expect(document.getElementById("field-settings-sessions")).toBeNull();
    expect(document.getElementById("field-settings-roster")).toBeTruthy();
    openSettingsSubpage("params");
    await waitFor(() => expect(document.getElementById("field-settings-params")).toBeTruthy());
    expect(document.getElementById("field-settings-roster")).toBeNull();
    openSettingsSubpage("collab");
    await waitFor(() => expect(document.getElementById("field-settings-collab")).toBeTruthy());
    expect(document.getElementById("field-settings-collab-tools")).toBeTruthy();
    expect(document.getElementById("field-settings-params")).toBeNull();
    openSettingsSubpage("goal");
    await waitFor(() => expect(document.getElementById("field-settings-goal")).toBeTruthy());
    expect((screen.getByLabelText("编辑目标文档") as HTMLTextAreaElement).value).toBe("跨子页保留的目标草稿");
    // 草稿仍在 → 顶部镜头签离开依旧被守卫拦下（单层确认而不是丢草稿）。
    fireEvent.click(document.getElementById("field-tab-works")!);
    expect(within(await screen.findByRole("dialog")).getByText("还有没提交的草稿")).toBeTruthy();
  });

  it("深链落点：sessions→会话归属、settings→项目状态与参数、workstreams→花名册、goal→目标文档", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const { rerender } = render(<FieldSpacePage navTarget={{ key: "p-a", view: "sessions", seq: 1 }} />);
    await screen.findByRole("heading", { level: 2, name: "会话归属" });
    expect(document.querySelector(".sf-field-settings-main")?.getAttribute("data-active-subpage")).toBe("sessions");
    expect(document.getElementById("field-settings-goal")).toBeNull();
    expect(document.querySelectorAll('[data-kr-panel]').length).toBe(0);

    rerender(<FieldSpacePage navTarget={{ key: "p-a", view: "settings", seq: 2 }} />);
    await screen.findByRole("heading", { level: 2, name: "项目状态与参数" });
    expect(document.querySelector(".sf-field-settings-main")?.getAttribute("data-active-subpage")).toBe("params");
    expect(document.getElementById("field-settings-sessions")).toBeNull();

    rerender(<FieldSpacePage navTarget={{ key: "p-a", view: "workstreams", seq: 3 }} />);
    await screen.findByRole("heading", { level: 2, name: "花名册" });
    expect(document.querySelector(".sf-field-settings-main")?.getAttribute("data-active-subpage")).toBe("roster");

    rerender(<FieldSpacePage navTarget={{ key: "p-a", view: "goal", seq: 4 }} />);
    await screen.findByRole("heading", { level: 2, name: "目标文档" });
    expect(document.querySelector(".sf-field-settings-main")?.getAttribute("data-active-subpage")).toBe("goal");
    // 默认只渲染当前子页：其它子页与「项目治理」都不在 DOM。
    expect(document.getElementById("field-settings-params")).toBeNull();
    expect(document.getElementById("field-settings-governance")).toBeNull();
  });
});

describe("m6x-field · 名册整表重取（含空表）、归档分组与迟到响应", () => {
  it("花名册把活跃成员与已归档·历史绑定分组并拆计数；改岗位后整表重取可以为空表；迟到旧名册不覆盖新名册", async () => {
    await renderSpace("p-a");
    await screen.findByRole("heading", { level: 2, name: "晨光主视觉" });
    await openSettingsTab();
    openSettingsSubpage("roster");
    const counts = await screen.findByTestId("field-roster-counts");
    expect(counts.textContent).toContain("活跃成员 2");
    expect(counts.textContent).toContain("已归档 1");
    const work = document.querySelector<HTMLElement>('[data-roster-row="s-work"]')!;
    expect(work).toBeTruthy();
    expect(work.getAttribute("data-roster-row")).toBe("s-work");
    const archived = document.querySelector<HTMLElement>('[data-testid="field-roster-archived"]')!;
    expect(archived.textContent).toContain("已归档 · 历史绑定");
    expect(archived.textContent).toContain("旧统筹间");
    // 已归档行只读展示岗位，不提供岗位切换按钮；仍可在「会话归属」解除关联（另有专门用例）。
    expect(within(archived).queryAllByRole("button")).toHaveLength(0);

    // 角色变更 → PATCH 成功后整表重取返回空表 []：必须如实应用空表（旧实现只在非空时覆盖）。
    mock.flags.sessionsOverride = [];
    fireEvent.click(within(work).getByRole("button", { name: "负责人" }));
    await waitFor(() => expect(mock.callsTo("PATCH", "/superfish/api/n1/projects/p-a/sessions/s-work")).toHaveLength(1));
    await waitFor(() => expect(screen.getByText("还没有成员。先在上面「会话归属」里绑定会话。")).toBeTruthy());
    expect(document.querySelector('[data-roster-row="s-work"]')).toBeNull();
    expect(document.querySelector('[data-testid="field-roster-archived"]')).toBeNull();
    expect(screen.getByTestId("field-roster-counts").textContent).toContain("活跃成员 0");

    // 手动刷新名册：整表恢复为服务端真实返回的一条活跃成员。
    mock.flags.sessionsOverride = undefined;
    const sp = mock.findSpace("p-a")!;
    sp.sessions = [binding({ sessionUid: "s-pm", hostSessionId: "host-pm", name: "统筹间", botId: "bot-pm", botName: "制片", roleKey: "pm", roleLabel: "项目经理", roleTitle: "项目经理" })];
    fireEvent.click(screen.getByTestId("field-roster-refresh"));
    await waitFor(() => expect(document.querySelector('[data-roster-row="s-pm"]')).toBeTruthy());
    expect(screen.getByTestId("field-roster-counts").textContent).toContain("活跃成员 1");
    expect(screen.queryByText("还没有成员。先在上面「会话归属」里绑定会话。")).toBeNull();

    // 并发/迟到：先发出的刷新（旧名册）晚到，不得覆盖后一次写入触发的整表重取（新名册）。
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
    mock.flags.sessionSources = [
      async () => { await oldGate; return ok([binding({ sessionUid: "s-pm", name: "旧名册里的统筹间", botId: "bot-pm", botName: "制片", roleKey: "pm", roleLabel: "项目经理", roleTitle: "项目经理" })]); },
      async () => ok([binding({ sessionUid: "s-pm", name: "新名册·统筹间", botId: "bot-pm", botName: "制片", roleKey: "pm", roleLabel: "项目经理", roleTitle: "项目经理" })]),
    ];
    fireEvent.click(screen.getByTestId("field-roster-refresh"));
    const rowPm = () => document.querySelector<HTMLElement>('[data-roster-row="s-pm"]')!;
    fireEvent.click(within(rowPm()).getByRole("button", { name: "负责人" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认设为负责人" }));
    await waitFor(() => expect(rowPm().textContent).toContain("新名册·统筹间"));
    releaseOld();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(rowPm().textContent).toContain("新名册·统筹间");
    expect(rowPm().textContent).not.toContain("旧名册里的统筹间");
  });

  it("会话归属：已归档历史绑定不计活跃、仍可解绑；解绑成功后以服务端整表（可为空表）替换，清掉幽灵行", async () => {
    await renderSpace("p-a");
    await screen.findByRole("heading", { level: 2, name: "晨光主视觉" });
    await openSettingsTab();
    openSettingsSubpage("sessions");
    const panel = await screen.findByTestId("field-sessions-panel");
    const roster = await within(panel).findByRole("list", { name: "本现场会话归属" });
    await waitFor(() => expect(within(roster).getByText("画面组")).toBeTruthy());
    expect(panel.textContent).toContain("活跃绑定 2 个会话");
    expect(panel.textContent).toContain("已归档 · 历史绑定 1 个");
    expect(within(roster).getAllByRole("listitem")).toHaveLength(2);
    const archivedList = within(panel).getByRole("list", { name: "已归档的历史绑定" });
    expect(within(archivedList).getAllByRole("listitem")).toHaveLength(1);
    const archivedRow = within(archivedList).getByText("旧统筹间").closest("li")!;
    expect(archivedRow.textContent).toContain("已归档 · 历史绑定");
    expect((within(archivedRow).getByRole("button", { name: "解绑" }) as HTMLButtonElement).disabled).toBe(false);

    // 解绑「画面组」：DELETE 成功后整表重取返回 [] → 幽灵行全部清掉，如实显示尚未绑定。
    mock.flags.sessionsOverride = [];
    const workRow = within(roster).getByText("画面组").closest("li")!;
    fireEvent.click(within(workRow).getByRole("button", { name: "解绑" }));
    fireEvent.click(within(workRow).getByRole("button", { name: "确认解绑" }));
    await waitFor(() => expect(mock.callsTo("DELETE", "/superfish/api/n1/projects/p-a/sessions/s-work")).toHaveLength(1));
    await waitFor(() => expect(within(panel).getByText("尚未绑定会话")).toBeTruthy());
    expect(within(panel).queryByText("画面组")).toBeNull();
    expect(within(panel).queryByText("旧统筹间")).toBeNull();
    expect(within(panel).getByText(/已解除「画面组」与本现场的绑定/)).toBeTruthy();
    expect(panel.textContent).toContain("活跃绑定 0 个会话");
  });
});

describe("m6x-field · 目标进度与关键成果抽屉", () => {
  it("主口径（加权进度）与副口径（完成叶子）分开标注；标题取目标文档；当前/退役/legacy 分桶折叠；专用细轨不回退", async () => {
    await renderSpace("p-a");
    await screen.findByRole("heading", { level: 2, name: "晨光主视觉" });
    const pct = await screen.findByTestId("field-progress-pct");
    expect(pct.textContent).toContain("加权进度 60%");
    expect(pct.textContent).toContain("完成叶子 9/10 项");
    expect(pct.textContent).not.toMatch(/^9\/10 项 · 60%$/);
    // 正文标题取目标文档首个非空行（去 # 标记），绝不是退役 KR 标题。
    expect(document.querySelector(".sf-field-progress-title")?.textContent).toBe("晨光总目标");
    expect(document.querySelector(".sf-field-progress-title")?.textContent).not.toContain("已退役目标1");
    expect(document.querySelector(".sf-field-progress-title")?.textContent).not.toContain("当前目标A");

    fireEvent.click(document.getElementById("field-progress-strip")!);
    expect(screen.getByRole("heading", { name: "目标进度与关键成果" })).toBeTruthy();
    const bar = screen.getByRole("progressbar", { name: /晨光总目标 目标进度/ });
    expect(bar.getAttribute("aria-valuenow")).toBe("60");
    expect(bar.getAttribute("aria-valuemin")).toBe("0");
    expect(bar.getAttribute("aria-valuemax")).toBe("100");
    expect(bar.className).toContain("sf-field-progress-track--panel");
    expect(screen.getByTestId("field-progress-goal-title").textContent).toBe("晨光总目标");
    expect(screen.getByTestId("field-progress-drawer-main").textContent).toBe("加权进度 60%");
    const detail = screen.getByTestId("field-progress-drawer-detail").textContent || "";
    expect(detail).toContain("9/10 项");
    expect(detail).toContain("仅作副口径");
    expect(detail).not.toContain("工作线");

    // 当前 2 条（active + achieved）；退役 2 条 / legacy 1 条默认折叠不渲染。
    expect(document.querySelector('[data-kr-panel="kr-active"]')).toBeTruthy();
    expect(document.querySelector('[data-kr-panel="kr-done"]')).toBeTruthy();
    expect(document.querySelector('[data-kr-panel="kr-ret1"]')).toBeNull();
    expect(document.querySelector('[data-kr-panel="kr-ret2"]')).toBeNull();
    expect(document.querySelector('[data-kr-panel="kr-leg1"]')).toBeNull();
    expect(screen.getByTestId("field-kr-summary").textContent).toBe("当前 2 · 已退役 2 · 历史未评审 1");
    expect(screen.getByRole("tab", { name: /关键成果/ }).textContent).toContain("2");
    expect(document.getElementById("field-kr-history-retired")?.getAttribute("aria-expanded")).toBe("false");
    expect(document.getElementById("field-kr-history-legacy")?.getAttribute("aria-expanded")).toBe("false");

    // 展开已退役：真实历史卡出现（保留状态与证据），再次点击收起。
    fireEvent.click(document.getElementById("field-kr-history-retired")!);
    expect(document.getElementById("field-kr-history-retired")?.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector('[data-kr-panel="kr-ret1"]')?.textContent).toContain("已退役");
    expect(document.querySelector('[data-kr-panel="kr-ret2"]')).toBeTruthy();
    fireEvent.click(document.getElementById("field-kr-history-retired")!);
    expect(document.querySelector('[data-kr-panel="kr-ret1"]')).toBeNull();

    // 固定底部主操作：去项目治理（真实切到项目设置 → 项目治理子页）。
    fireEvent.click(screen.getByRole("button", { name: /去「项目设置 · 项目治理」管理关键成果/ }));
    await waitFor(() => expect(document.getElementById("field-tab-settings")?.getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(document.querySelector(".sf-field-settings-main")?.getAttribute("data-active-subpage")).toBe("governance"));
    expect(document.getElementById("field-settings-governance")).toBeTruthy();
    expect(screen.getByTestId("field-governance-counts").textContent).toBe("当前 2 · 已退役 2 · 历史未评审 1");

    // CSS 静态回归：基础轨道 display:block/flex:none/width:100%/height:6px，旧 flex:1 1 160px 只允许出现在正文横排作用域。
    const base = cssRule(FIELD_CSS, ".sf-field-progress-track");
    expect(base).toContain("display: block");
    expect(base).toContain("flex: none");
    expect(base).toContain("width: 100%");
    expect(base).toContain("height: 6px");
    expect(base).not.toContain("flex: 1 1 160px");
    expect(cssRule(FIELD_CSS, ".sf-field-progress > .sf-field-progress-track")).toContain("flex: 1 1 160px");
    const panel = cssRule(FIELD_CSS, ".sf-field-progress-track--panel");
    expect(panel).toContain("display: block");
    expect(panel).toContain("flex: none");
    expect(panel).toContain("width: 100%");
    expect(panel).toContain("height: 6px");
    expect(FIELD_CSS.match(/\n\.sf-field-progress-track \{/g)?.length).toBe(1);
  });

  it("深链指向已退役 KR：自动展开历史分组并定位；fallback 只算当前 KR；全退役且无成果不显示假 0%", async () => {
    // 1) fallback：无 classic 进度、无成果、仅 retired/legacy → 不画假进度（旧实现 0/5 · 0%）。
    mock.findSpace("p-b")!.keyResults = [
      kr("b-ret", "退役KR", "retired"), kr("b-leg", "历史KR", "legacy_unreviewed"),
    ];
    await renderSpace("p-b");
    await screen.findByText("这个现场还没有成果需求");
    expect(screen.queryByTestId("field-progress-pct")).toBeNull();
    expect(document.getElementById("field-progress-strip")).toBeNull();

    // 2) 混合 KR（无 classic）：只把当前 KR 计入分母：achieved 1 / current 2 = 50%，绝不 1/4。
    mock.findSpace("p-b")!.keyResults = [
      kr("b-active", "当前A", "active"), kr("b-done", "当前B", "achieved"),
      kr("b-ret", "退役KR", "retired"), kr("b-leg", "历史KR", "legacy_unreviewed"),
    ];
    cleanup();
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-b");
    render(<FieldSpacePage />);
    const pct = await screen.findByTestId("field-progress-pct");
    expect(pct.textContent).toContain("当前关键成果达成 1/2 项");
    expect(pct.textContent).toContain("50%");
    expect(pct.textContent).not.toContain("1/4");
    expect(pct.textContent).not.toContain("2/4");

    // 3) 深链直接定位已退役 KR：抽屉自动打开、历史分组自动展开并高亮指定项。
    cleanup();
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const handled: number[] = [];
    render(<FieldSpacePage navTarget={{ key: "p-a", view: "results", krId: "kr-ret1", seq: 1 }} onNavTargetHandled={(s) => handled.push(s)} />);
    await screen.findByRole("heading", { name: "目标进度与关键成果" });
    await waitFor(() => expect(document.querySelector('[data-kr-panel="kr-ret1"]')?.getAttribute("data-focused")).toBe("true"));
    expect(document.getElementById("field-kr-history-retired")?.getAttribute("aria-expanded")).toBe("true");
    expect(within(document.querySelector<HTMLElement>('[data-kr-panel="kr-ret1"]')!).getByTestId("field-kr-focused").textContent).toContain("已定位");
    expect(document.querySelector('[data-kr-panel="kr-leg1"]')).toBeNull();
    await waitFor(() => expect(handled).toContain(1));
  });
});

describe("m6x-field · 插画切边与空态比例", () => {
  it("现场背景采用方案 A（全幅柔光 + 径向遮罩，无右/上硬切）；空态与作品页插画按母版比例完整呈现", async () => {
    const ambient = cssRule(FIELD_CSS, ".sf-field-ambient-img");
    expect(ambient).toContain("inset: 0");
    expect(ambient).toContain("width: 100%");
    expect(ambient).toContain("height: 100%");
    expect(ambient).toContain("object-fit: cover");
    expect(ambient).toContain("object-position: center 42%");
    expect(ambient).toContain("mask-image: radial-gradient(");
    expect(ambient).not.toContain("right: -40px");
    expect(ambient).not.toContain("top: -30px");
    expect(ambient).not.toContain("border-radius: 32px");
    expect(FIELD_CSS).toContain('data-theme="dark"] .sf-field-ambient-img { opacity: 0.12; }');
    expect(FIELD_CSS).toContain("opacity: 0.16;");
    // 空态鲸鱼母版 1920×1080：按 16:9 展示并 contain，不再用 4:3 + cover 裁掉鲸尾/灯塔。
    expect(cssRule(FIELD_CSS, ".sf-field-empty-art")).toContain("aspect-ratio: 16 / 9");
    expect(cssRule(FIELD_CSS, ".sf-field-empty-art img")).toContain("object-fit: contain");
    expect(cssRule(FIELD_CSS, ".sf-field-empty-art img")).not.toContain("object-fit: cover");
    // 方形静物（960×960）在资料侧栏与首现卡：按 1:1 展示，不再 16:10 / 4:3 + cover 裁上下。
    expect(cssRule(FIELD_CSS, ".sf-field-rail-art")).toContain("aspect-ratio: 1 / 1");
    expect(cssRule(FIELD_CSS, ".sf-field-firstrun-art")).toContain("aspect-ratio: 1 / 1");
    expect(cssRule(FIELD_CSS, ".sf-field-rail-art img")).toContain("object-fit: contain");
    expect(cssRule(FIELD_CSS, ".sf-field-firstrun-art img")).toContain("object-fit: contain");

    const worksCss = readFileSync(join(process.cwd(), "src/client/works/worksStyles.ts"), "utf8");
    expect(cssRule(worksCss, ".sfw-empty-art")).toContain("aspect-ratio: 16 / 9");
    expect(cssRule(worksCss, ".sfw-empty-art")).toContain("object-fit: contain");
    expect(cssRule(worksCss, ".sfw-empty-art")).not.toContain("16 / 10");

    // 真实渲染：现场空成果的鲸鱼插画与作品页空态用的是同一张母版资产（不裁切、非 base64）。
    await renderSpace("p-b");
    await screen.findByText("这个现场还没有成果需求");
    const fieldArt = document.querySelector<HTMLImageElement>(".sf-field-empty-art img");
    expect(fieldArt?.getAttribute("src")).toBe("/superfish/api/v3/final-assets/r2-artwork-whale-v1.webp");

    cleanup();
    mock.flags.classicListIds = ["p-b"];
    render(<WorksPage />);
    const wall = await screen.findByTestId("sfw-empty");
    const worksArt = within(wall).getByTestId("sfw-empty-art") as HTMLImageElement;
    expect(worksArt.getAttribute("src")).toBe("/superfish/api/v3/final-assets/r2-artwork-whale-v1.webp");
    expect(worksArt.getAttribute("alt")).toContain("鲸鱼");
    expect(wall.textContent).toContain("这里还没有成果作品");
  });
});

describe("m6x-field · 独立短消息（Feedback 浮层）与全局反馈规则", () => {
  it("成功消息是独立 Feedback 浮层（不占页面布局、可手动关闭、重复消息不叠加）；失败消息 tone=danger 保持到用户关闭；切空间清旧消息", async () => {
    await renderSpace("p-a");
    await screen.findByRole("heading", { level: 2, name: "晨光主视觉" });
    // 成功反馈：重命名 → 独立浮层。
    let menu = openSpaceMenu();
    fireEvent.click(within(menu).getByRole("button", { name: "重命名 晨光短片" }));
    fireEvent.change(within(menu).getByLabelText("修改现场名称"), { target: { value: "晨光短片·一" } });
    fireEvent.click(within(menu).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(feedbackEl()?.textContent || "").toContain("现场名称已更新"));
    const fb = feedbackEl()!;
    expect(fb.getAttribute("data-tone")).toBe("ok");
    expect(fb.querySelector('[role="status"]')).toBeTruthy();
    expect(document.querySelector(".sf-field-notice")).toBeNull();
    expect(document.querySelector('[data-testid="field-body"]')?.contains(fb)).toBe(false);
    expect(document.querySelector(".sf-feedback-stack")?.contains(fb)).toBe(true);
    // 新消息替换旧消息：重复操作仍只有一个浮层卡片（按 notice.id 重新计时，不堆叠）。
    fireEvent.click(within(menu).getByRole("button", { name: "重命名 晨光短片·一" }));
    fireEvent.change(within(menu).getByLabelText("修改现场名称"), { target: { value: "晨光短片·二" } });
    fireEvent.click(within(menu).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.getByTestId("field-project-title").textContent).toBe("晨光短片·二"));
    await waitFor(() => expect(document.querySelectorAll(".sf-field-root .sf-feedback")).toHaveLength(1));
    // 手动关闭。
    fireEvent.click(within(feedbackEl()!).getByRole("button", { name: "关闭提示" }));
    await waitFor(() => expect(feedbackEl()).toBeNull());

    // 失败反馈：切到目标文档，制造保存失败（服务端 500）→ 现场另触发一条 error 短消息（验收失败路径不适用），
    // 用深链缺失作品 + krId 触发 actions.setNotice("error", …)。
    cleanup();
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    render(<FieldSpacePage navTarget={{ key: "p-a", view: "results", workId: "d-missing", krId: "kr-active", seq: 1 }} />);
    await waitFor(() => expect(feedbackEl()?.textContent || "").toContain("已改为定位关键成果（kr-active）"));
    const errFb = feedbackEl()!;
    expect(errFb.getAttribute("data-tone")).toBe("danger");
    expect(errFb.querySelector('[role="alert"]')).toBeTruthy();
    // 错误不会被自动收起：等待一小段时间后仍在；点击关闭才消失。
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(feedbackEl()).toBeTruthy();
    // 切空间清旧消息。
    openSpaceMenu();
    fireEvent.click(document.getElementById("field-space-chip-p-b")!);
    await waitFor(() => expect(screen.getByTestId("field-project-title").textContent).toBe("夜航海报"));
    expect(feedbackEl()).toBeNull();
  });
});

describe("m6x-field · 成果需求统一内核（重开 / 换项目防重复创建，重试只走 /ask）", () => {
  it("真实创建后：回执叉关与切项目再开都清掉草稿，不会重复 POST；未选收件人只保存不投递", async () => {
    await renderSpace("p-a");
    await screen.findByRole("heading", { level: 2, name: "晨光主视觉" });
    fireEvent.click(document.getElementById("field-open-commission")!);
    let dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("成果名称"), { target: { value: "新片头" } });
    fireEvent.change(within(dialog).getByLabelText("交付要求与验收约定"), { target: { value: "做一条 30 秒片头" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建需求" }));
    await waitFor(() => expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")).toHaveLength(1));
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")[0]!.body.teamSessionUids).toEqual([]);
    const receipt = await within(dialog).findByTestId("commission-receipt");
    expect(receipt.textContent).toContain("已保存需求记录（未投递）");
    // 回执阶段直接点叉（不是「完成」）：同样清草稿再关闭。
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(feedbackEl()?.textContent || "").toContain("已创建成果需求「新片头」"));
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")).toHaveLength(1);
    await waitFor(() => expect(screen.getByTestId("field-project-title").textContent).toBe("晨光短片"));

    // 同项目重开：草稿已清（空表单），绝不二次创建。
    fireEvent.click(document.getElementById("field-open-commission")!);
    dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("成果名称") as HTMLInputElement).value).toBe("");
    expect((within(dialog).getByLabelText("交付要求与验收约定") as HTMLTextAreaElement).value).toBe("");
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")).toHaveLength(1);

    // 未提交就取消 → 草稿保留；切到另一个项目再开是另一项目空草稿；切回 A 仍是那条未提交草稿，且没有新建记录。
    fireEvent.change(within(dialog).getByLabelText("成果名称"), { target: { value: "留着没发的草稿" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    openSpaceMenu();
    fireEvent.click(document.getElementById("field-space-chip-p-b")!);
    // A 还有未提交草稿 → 统一守卫先确认，保留草稿后切到 B。
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "保留草稿并离开" }));
    await waitFor(() => expect(screen.getByTestId("field-project-title").textContent).toBe("夜航海报"));
    fireEvent.click(document.getElementById("field-open-commission")!);
    dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("成果名称") as HTMLInputElement).value).toBe("");
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    openSpaceMenu();
    fireEvent.click(document.getElementById("field-space-chip-p-a")!);
    await waitFor(() => expect(screen.getByTestId("field-project-title").textContent).toBe("晨光短片"));
    fireEvent.click(document.getElementById("field-open-commission")!);
    dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("成果名称") as HTMLInputElement).value).toBe("留着没发的草稿");
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")).toHaveLength(1);
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-b/outcomes")).toHaveLength(0);
  });

  it("旧服无回执：如实提示未确认；重试仅走 /ask 并合并真实回执，不新建第二条记录，不把入队夸报成功", async () => {
    await renderSpace("p-a");
    await screen.findByRole("heading", { level: 2, name: "晨光主视觉" });
    fireEvent.click(document.getElementById("field-open-commission")!);
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("成果名称"), { target: { value: "要投递的新片头" } });
    fireEvent.change(within(dialog).getByLabelText("交付要求与验收约定"), { target: { value: "交 30 秒片头" } });
    // 只勾活跃的「制片 · 统筹间」；已归档的「旧统筹间」是 disabled、不参与投递。
    const boxes = within(dialog).getAllByRole("checkbox") as HTMLInputElement[];
    const targetBox = boxes.find((box) => {
      const label = box.closest("label")?.textContent ?? "";
      return label.includes("统筹间") && !label.includes("旧");
    })!;
    expect(targetBox.disabled).toBe(false);
    fireEvent.click(targetBox);
    fireEvent.click(within(dialog).getByRole("button", { name: "创建需求" }));
    await waitFor(() => expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")).toHaveLength(1));
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")[0]!.body.teamSessionUids).toEqual(["s-pm"]);
    const receipt = await within(dialog).findByTestId("commission-receipt");
    await waitFor(() => expect(receipt.textContent).toContain("需求已保存，投递结果未确认"));
    expect(receipt.textContent).toContain("不能视为投递成功");
    // 重试：只调用 /ask，不再次 POST outcomes。
    fireEvent.click(within(dialog).getByRole("button", { name: "重新推送并获取回执" }));
    await waitFor(() => expect(mock.callsTo("POST", "/superfish/api/n1/outcomes/out-new-1/ask")).toHaveLength(1));
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")).toHaveLength(1);
    const askBody = mock.callsTo("POST", "/superfish/api/n1/outcomes/out-new-1/ask")[0]!.body;
    expect(askBody.targetSessionUids).toEqual(["s-pm"]);
    expect(askBody.isRevision).toBe(false);
    expect(askBody.intent).toBe("redelivery");
    await waitFor(() => expect(receipt.textContent).toContain("所选会话均已确认开跑"));
    expect(receipt.textContent).toContain("已确认开跑");
    expect(receipt.textContent).not.toContain("投递结果未确认");
  });

  it("需求表单内「新建会话」：同一时刻只留一个弹窗（现场自己的新建会话），关闭后带着原草稿回到需求表单且不创建需求", async () => {
    await renderSpace("p-a");
    await screen.findByRole("heading", { level: 2, name: "晨光主视觉" });
    fireEvent.click(document.getElementById("field-open-commission")!);
    let dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("成果名称"), { target: { value: "等新会话的草稿" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "新建会话" }));
    await screen.findByRole("heading", { name: "一步新建并绑定项目会话" });
    // 需求弹窗先让位：同一时刻只有一个 SfDialog。
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.queryByLabelText("成果名称")).toBeNull();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "一步新建并绑定项目会话" })).toBeNull());
    dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("成果名称") as HTMLInputElement).value).toBe("等新会话的草稿");
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")).toHaveLength(0);
  });
});

describe("m6x-field · 成果需求关闭回执提示分流（仅真实全部确认开跑才 ok，其余 warn 不冒充成功）", () => {
  function pickSession(dialog: HTMLElement, labelPart: string): void {
    const boxes = within(dialog).getAllByRole("checkbox") as HTMLInputElement[];
    const box = boxes.find((b) => !b.disabled && (b.closest("label")?.textContent ?? "").includes(labelPart));
    if (!box) throw new Error(`未找到可勾选的会话：${labelPart}`);
    if (!box.checked) fireEvent.click(box);
  }

  async function submitCommission(name: string, spec: string, labels: string[]): Promise<HTMLElement> {
    await renderSpace("p-a");
    await screen.findByRole("heading", { level: 2, name: "晨光主视觉" });
    fireEvent.click(document.getElementById("field-open-commission")!);
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("成果名称"), { target: { value: name } });
    fireEvent.change(within(dialog).getByLabelText("交付要求与验收约定"), { target: { value: spec } });
    for (const label of labels) pickSession(dialog, label);
    fireEvent.click(within(dialog).getByRole("button", { name: "创建需求" }));
    await within(dialog).findByTestId("commission-receipt");
    return dialog;
  }

  async function expectDraftClearedAndSingleCreate(name: string): Promise<void> {
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")).toHaveLength(1);
    fireEvent.click(document.getElementById("field-open-commission")!);
    const fresh = await screen.findByRole("dialog");
    expect((within(fresh).getByLabelText("成果名称") as HTMLInputElement).value).toBe("");
    expect((within(fresh).getByLabelText("交付要求与验收约定") as HTMLTextAreaElement).value).toBe("");
    fireEvent.click(within(fresh).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")).toHaveLength(1);
    expect(mock.findSpace("p-a")!.outcomes.filter((o: any) => o.name === name)).toHaveLength(1);
  }

  it("全部确认开跑（isPushReceipt 合法且 requestedCount>0、confirmedRunningCount===requestedCount、failed=0、queued=0）：tone=ok，草稿清理并静默刷新", async () => {
    mock.flags.initialReceipt = true;
    const getBefore = mock.callsTo("GET", "/superfish/api/n1/projects/p-a/outcomes").length;
    const dialog = await submitCommission("全绿回执片头", "全绿回执片头说明", ["统筹间", "画面组"]);
    const receipt = within(dialog).getByTestId("commission-receipt");
    expect(receipt.getAttribute("data-kind")).toBe("running");
    expect(receipt.getAttribute("data-tone")).toBe("ok");
    // 弹窗未关闭前不提前弹页级结果提示。
    expect(feedbackEl()).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(feedbackEl()?.getAttribute("data-tone")).toBe("ok"));
    const fb = feedbackEl()!;
    expect(fb.textContent).toContain("已创建成果需求「全绿回执片头」");
    expect(fb.textContent).toContain("2 个会话已确认开跑");
    expect(fb.textContent).not.toContain("投递未确认");
    expect(fb.querySelector('[role="status"]')).toBeTruthy();

    // 静默刷新重新拉取真实现场数据，新成果已落列表并选中。
    await waitFor(() =>
      expect(mock.callsTo("GET", "/superfish/api/n1/projects/p-a/outcomes").length).toBeGreaterThan(getBefore),
    );
    await screen.findByRole("heading", { level: 2, name: "全绿回执片头" });
    await expectDraftClearedAndSingleCreate("全绿回执片头");
  });

  it("部分失败（1 已开跑 + 1 失败）：弹窗内失败原因与重试入口不隐藏；关闭后 tone=warn 持久保留，如实说明记录已创建但投递未确认", async () => {
    mock.flags.initialReceiptBuilder = (team) => ({
      requestedCount: team.length,
      confirmedRunningCount: 1,
      queuedUnconfirmedCount: 0,
      failedCount: 1,
      perSession: team.map((uid, index) =>
        index === 0
          ? { sessionUid: uid, status: "running", message: "已开始处理" }
          : { sessionUid: uid, status: "failed", message: "目标会话不可写：接收端暂离线" },
      ),
      honestSummary: "1 个已确认开跑，1 个投递失败",
    });
    const dialog = await submitCommission("部分失败片头", "部分失败片头说明", ["统筹间", "画面组"]);
    const receipt = within(dialog).getByTestId("commission-receipt");
    expect(receipt.getAttribute("data-kind")).toBe("partial-failure");
    expect(receipt.getAttribute("data-tone")).toBe("danger");
    expect(receipt.textContent).toContain("目标会话不可写：接收端暂离线");
    // 弹窗内重试入口保留可用（只走 /ask），未点击前不提前关闭。
    const retryBtn = within(dialog).getByRole("button", { name: "重试失败会话" }) as HTMLButtonElement;
    expect(retryBtn.disabled).toBe(false);
    expect(screen.getByRole("dialog")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(feedbackEl()?.getAttribute("data-tone")).toBe("warn"));
    const fb = feedbackEl()!;
    const text = fb.textContent || "";
    expect(text).toContain("已创建成果需求「部分失败片头」");
    expect(text).toContain("记录已创建，但投递未确认");
    expect(text).toContain("1 个投递失败");
    expect(text).toContain("1 个已确认开跑");
    expect(text).toContain("不能视为投递成功");
    expect(text).toContain("给伙伴留言");
    expect(text).toContain("伙伴的来话");
    expect(text).not.toContain("均已确认开跑");
    expect(fb.getAttribute("data-tone")).not.toBe("ok");
    expect(fb.querySelector('[role="alert"]')).toBeTruthy();
    // warn 不自动消失（不隐藏失败/未确认事实）。
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(feedbackEl()?.getAttribute("data-tone")).toBe("warn");

    // 现场保留该条成果记录并选中它，查看与重投入口（修改想法输入框 / 伙伴的来话）都在。
    await screen.findByRole("heading", { level: 2, name: "部分失败片头" });
    const created = mock.findSpace("p-a")!.outcomes.find((o: any) => o.name === "部分失败片头")!;
    expect(document.querySelector(`[data-outcome-chip="${created.id}"]`)?.getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByLabelText("修改想法") as HTMLTextAreaElement).disabled).toBe(false);
    expect(document.querySelector('[aria-label="伙伴的来话"]')).toBeTruthy();
    await expectDraftClearedAndSingleCreate("部分失败片头");
    expect(mock.callsTo("POST", "/superfish/api/n1/outcomes/out-new-1/ask")).toHaveLength(0);
  });

  it("无回执（选了会话但旧服未返回 initialReceipt）：点叉关闭也 tone=warn，说明记录已创建但投递未确认，绝不写已送达", async () => {
    const dialog = await submitCommission("无回执片头", "无回执片头说明", ["统筹间"]);
    const receipt = within(dialog).getByTestId("commission-receipt");
    expect(receipt.getAttribute("data-kind")).toBe("unconfirmed");
    expect(receipt.getAttribute("data-tone")).toBe("warn");
    expect(within(dialog).getByRole("button", { name: "重新推送并获取回执" })).toBeTruthy();

    // 回执页点右上角「关闭」（叉）同样走 onDone 分流，而不是统一报 ok。
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(feedbackEl()?.getAttribute("data-tone")).toBe("warn"));
    const text = feedbackEl()?.textContent || "";
    expect(text).toContain("已创建成果需求「无回执片头」");
    expect(text).toContain("记录已创建，但投递未确认");
    expect(text).toContain("未返回有效投递回执");
    expect(text).toContain("不能视为投递成功");
    for (const bad of ["伙伴已接手", "伙伴已开始制作", "已开始制作", "已送达", "均已确认开跑"]) {
      expect(text).not.toContain(bad);
    }
    await screen.findByRole("heading", { level: 2, name: "无回执片头" });
    await expectDraftClearedAndSingleCreate("无回执片头");
  });

  it("入队未确认（queuedUnconfirmedCount>0）、回执字段不合法（isPushReceipt=false）均一律 warn 不给 ok", async () => {
    mock.flags.initialReceiptBuilder = (team) => ({
      requestedCount: team.length,
      confirmedRunningCount: 0,
      queuedUnconfirmedCount: team.length,
      failedCount: 0,
      perSession: team.map((uid) => ({ sessionUid: uid, status: "queued_unconfirmed", message: "排队中，尚未确认接手" })),
      honestSummary: "已入队暂未确认",
    });
    const dialog1 = await submitCommission("入队未确认片头", "入队未确认说明", ["统筹间"]);
    fireEvent.click(within(dialog1).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(feedbackEl()?.getAttribute("data-tone")).toBe("warn"));
    expect(feedbackEl()?.textContent).toContain("已入队但暂未确认开跑");
    expect(feedbackEl()?.textContent).toContain("投递未确认");

    // 计数看似全绿但结构缺 perSession/honestSummary → isPushReceipt 判 false → warn。
    mock.flags.initialReceiptBuilder = (team) => ({
      requestedCount: team.length,
      confirmedRunningCount: team.length,
      failedCount: 0,
      queuedUnconfirmedCount: 0,
    });
    fireEvent.click(document.getElementById("field-open-commission")!);
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.change(within(dialog2).getByLabelText("成果名称"), { target: { value: "残缺回执片头" } });
    fireEvent.change(within(dialog2).getByLabelText("交付要求与验收约定"), { target: { value: "残缺回执说明" } });
    pickSession(dialog2, "统筹间");
    fireEvent.click(within(dialog2).getByRole("button", { name: "创建需求" }));
    await within(dialog2).findByTestId("commission-receipt");
    fireEvent.click(within(dialog2).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => {
      const fb = feedbackEl();
      expect(fb?.getAttribute("data-tone")).toBe("warn");
      expect(fb?.textContent || "").toContain("已创建成果需求「残缺回执片头」");
      expect(fb?.textContent || "").toContain("未返回有效投递回执");
    });
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")).toHaveLength(2);
  });

  it("首次部分失败→回执页重试真实成功→关闭按最终回执给 ok，不按首次失败误报", async () => {
    mock.flags.initialReceiptBuilder = (team) => ({
      requestedCount: team.length, confirmedRunningCount: 1, queuedUnconfirmedCount: 0, failedCount: 1,
      perSession: team.map((uid, index) => index === 0
        ? { sessionUid: uid, status: "running", message: "已开始处理" }
        : { sessionUid: uid, status: "failed", message: "目标会话不可写：接收端暂离线" }),
      honestSummary: "1 个已确认开跑，1 个投递失败",
    });
    mock.flags.askModes = ["running"];
    const dialog = await submitCommission("重试转正片头", "重试转正片头说明", ["统筹间", "画面组"]);
    const before = within(dialog).getByTestId("commission-receipt");
    expect(before.getAttribute("data-kind")).toBe("partial-failure");
    expect(before.getAttribute("data-tone")).toBe("danger");
    expect(feedbackEl()).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "重试失败会话" }));
    await waitFor(() => expect(within(dialog).getByTestId("commission-receipt").getAttribute("data-kind")).toBe("running"));
    const after = within(dialog).getByTestId("commission-receipt");
    expect(after.getAttribute("data-tone")).toBe("ok");
    const asks = mock.callsTo("POST", "/superfish/api/n1/outcomes/out-new-1/ask");
    expect(asks).toHaveLength(1);
    expect(asks[0]!.body).toMatchObject({ targetSessionUids: ["s-work"], isRevision: false, intent: "redelivery" });
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")).toHaveLength(1);
    // 回执页仍等用户关闭；关闭前不发页级提示。
    expect(feedbackEl()).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(feedbackEl()?.getAttribute("data-tone")).toBe("ok"));
    const text = feedbackEl()?.textContent || "";
    expect(text).toContain("已创建成果需求「重试转正片头」");
    expect(text).toContain("2 个会话已确认开跑");
    expect(text).not.toContain("投递未确认");
    expect(text).not.toContain("投递失败");
    expect(feedbackEl()?.querySelector('[role="status"]')).toBeTruthy();
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")).toHaveLength(1);
    await expectDraftClearedAndSingleCreate("重试转正片头");
  });

  it("首次部分失败→重试请求报错→保留真实失败回执并显示错误，关闭仍给 warn 不假成功", async () => {
    mock.flags.initialReceiptBuilder = (team) => ({
      requestedCount: team.length, confirmedRunningCount: 1, queuedUnconfirmedCount: 0, failedCount: 1,
      perSession: team.map((uid, index) => index === 0
        ? { sessionUid: uid, status: "running", message: "已开始处理" }
        : { sessionUid: uid, status: "failed", message: "目标会话不可写：接收端暂离线" }),
      honestSummary: "1 个已确认开跑，1 个投递失败",
    });
    mock.flags.askModes = ["error"];
    const dialog = await submitCommission("重试仍失败片头", "重试仍失败片头说明", ["统筹间", "画面组"]);
    fireEvent.click(within(dialog).getByRole("button", { name: "重试失败会话" }));
    await waitFor(() => expect(within(dialog).getByRole("alert").textContent).toContain("重新投递暂时失败"));
    // 报错不覆盖上次真实回执：仍显示 1 个失败，不前进到 running。
    expect(within(dialog).getByTestId("commission-receipt").getAttribute("data-kind")).toBe("partial-failure");
    expect(within(dialog).getByTestId("commission-receipt").textContent).toContain("目标会话不可写：接收端暂离线");
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")).toHaveLength(1);

    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(feedbackEl()?.getAttribute("data-tone")).toBe("warn"));
    const text = feedbackEl()?.textContent || "";
    expect(text).toContain("已创建成果需求「重试仍失败片头」");
    expect(text).toContain("记录已创建，但投递未确认");
    expect(text).toContain("1 个投递失败");
    expect(text).toContain("不能视为投递成功");
    expect(text).not.toContain("均已确认开跑");
    expect(feedbackEl()?.getAttribute("data-tone")).not.toBe("ok");
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")).toHaveLength(1);
  });

  it("重试返回已入队未确认：关闭仍给 warn，不把入队说成已确认开跑", async () => {
    mock.flags.initialReceiptBuilder = (team) => ({
      requestedCount: team.length, confirmedRunningCount: 0, queuedUnconfirmedCount: 0, failedCount: team.length,
      perSession: team.map((uid) => ({ sessionUid: uid, status: "failed", message: "目标会话不可写" })),
      honestSummary: `${team.length} 个投递失败`,
    });
    mock.flags.askModes = ["queued"];
    const dialog = await submitCommission("重试入队片头", "重试入队片头说明", ["统筹间"]);
    expect(within(dialog).getByTestId("commission-receipt").getAttribute("data-kind")).toBe("failed");
    fireEvent.click(within(dialog).getByRole("button", { name: "重试失败会话" }));
    await waitFor(() => expect(within(dialog).getByTestId("commission-receipt").getAttribute("data-kind")).toBe("queued"));
    expect(within(dialog).getByTestId("commission-receipt").getAttribute("data-tone")).toBe("warn");

    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(feedbackEl()?.getAttribute("data-tone")).toBe("warn"));
    const text = feedbackEl()?.textContent || "";
    expect(text).toContain("已入队但暂未确认开跑");
    expect(text).toContain("投递未确认");
    expect(text).not.toContain("均已确认开跑");
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")).toHaveLength(1);
  });

  it("慢 ask 在途：立即点完成/叉/Esc 都不关闭、不弹页级提示；响应落定 running 后点完成才按最终回执给 ok", async () => {
    mock.flags.initialReceiptBuilder = (team) => ({
      requestedCount: team.length, confirmedRunningCount: team.length - 1, queuedUnconfirmedCount: 0, failedCount: 1,
      perSession: team.map((uid, index) => index === 0
        ? { sessionUid: uid, status: "running", message: "已开始处理" }
        : { sessionUid: uid, status: "failed", message: "目标会话不可写：接收端暂离线" }),
      honestSummary: `${team.length - 1} 个已确认开跑，1 个投递失败`,
    });
    let release!: () => void;
    mock.flags.askHold = new Promise<void>((resolve) => { release = resolve; });
    mock.flags.askModes = ["running"];
    const dialog = await submitCommission("慢重试转正片头", "慢重试转正片头说明", ["统筹间", "画面组"]);
    expect(within(dialog).getByTestId("commission-receipt").getAttribute("data-kind")).toBe("partial-failure");
    fireEvent.click(within(dialog).getByRole("button", { name: "重试失败会话" }));
    expect(mock.callsTo("POST", "/superfish/api/n1/outcomes/out-new-1/ask")).toHaveLength(1);
    expect((within(dialog).getByRole("button", { name: "正在重新推送…" }) as HTMLButtonElement).disabled).toBe(true);
    const finishBtn = within(dialog).getByRole("button", { name: "完成" }) as HTMLButtonElement;
    expect(finishBtn.disabled).toBe(true);
    // 响应尚未返回：立即点完成 / 关闭（叉）/ Escape 都不得关闭，也不得把首次失败回执当最终结果弹提示。
    fireEvent.click(finishBtn);
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    fireEvent.keyDown(window, { key: "Escape" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(within(dialog).getByTestId("commission-receipt").getAttribute("data-kind")).toBe("partial-failure");
    expect(feedbackEl()).toBeNull();
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")).toHaveLength(1);

    // 响应落定：合并为最终 running；此时才允许关闭，并按最终回执给 ok。
    release();
    await waitFor(() => expect(within(dialog).getByTestId("commission-receipt").getAttribute("data-kind")).toBe("running"));
    expect(within(dialog).getByTestId("commission-receipt").getAttribute("data-tone")).toBe("ok");
    expect(feedbackEl()).toBeNull();
    await waitFor(() => expect((within(dialog).getByRole("button", { name: "完成" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(feedbackEl()?.getAttribute("data-tone")).toBe("ok"));
    const text = feedbackEl()?.textContent || "";
    expect(text).toContain("已创建成果需求「慢重试转正片头」");
    expect(text).toContain("2 个会话已确认开跑");
    expect(text).not.toContain("投递未确认");
    expect(text).not.toContain("投递失败");
    expect(mock.callsTo("POST", "/superfish/api/n1/outcomes/out-new-1/ask")).toHaveLength(1);
    await expectDraftClearedAndSingleCreate("慢重试转正片头");
  });

  it("慢 ask 在途：立即关闭不生效；响应落定 queued（warn）后再点叉，仍按最终真实回执给 warn 不冒充成功", async () => {
    mock.flags.initialReceiptBuilder = (team) => ({
      requestedCount: team.length, confirmedRunningCount: 0, queuedUnconfirmedCount: 0, failedCount: team.length,
      perSession: team.map((uid) => ({ sessionUid: uid, status: "failed", message: "目标会话不可写" })),
      honestSummary: `${team.length} 个投递失败`,
    });
    let release!: () => void;
    mock.flags.askHold = new Promise<void>((resolve) => { release = resolve; });
    mock.flags.askModes = ["queued"];
    const dialog = await submitCommission("慢重试入队片头", "慢重试入队片头说明", ["统筹间"]);
    expect(within(dialog).getByTestId("commission-receipt").getAttribute("data-kind")).toBe("failed");
    fireEvent.click(within(dialog).getByRole("button", { name: "重试失败会话" }));
    expect(mock.callsTo("POST", "/superfish/api/n1/outcomes/out-new-1/ask")).toHaveLength(1);
    expect((within(dialog).getByRole("button", { name: "完成" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    fireEvent.keyDown(window, { key: "Escape" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(within(dialog).getByTestId("commission-receipt").getAttribute("data-kind")).toBe("failed");
    expect(feedbackEl()).toBeNull();
    expect(mock.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")).toHaveLength(1);

    release();
    await waitFor(() => expect(within(dialog).getByTestId("commission-receipt").getAttribute("data-kind")).toBe("queued"));
    expect(within(dialog).getByTestId("commission-receipt").getAttribute("data-tone")).toBe("warn");
    await waitFor(() => expect((within(dialog).getByRole("button", { name: "完成" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(feedbackEl()?.getAttribute("data-tone")).toBe("warn"));
    const text = feedbackEl()?.textContent || "";
    expect(text).toContain("已创建成果需求「慢重试入队片头」");
    expect(text).toContain("已入队但暂未确认开跑");
    expect(text).toContain("投递未确认");
    expect(text).not.toContain("均已确认开跑");
    expect(mock.callsTo("POST", "/superfish/api/n1/outcomes/out-new-1/ask")).toHaveLength(1);
  });
});

describe("m6x-field · startedFraction 主口径与空间标题宽屏完整显示（p1-field-progress）", () => {
  function parseCssDecls(ruleBody: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const part of ruleBody.split(";")) {
      const idx = part.indexOf(":");
      if (idx < 0) continue;
      const k = part.slice(0, idx).trim().toLowerCase();
      const v = part.slice(idx + 1).trim();
      if (k) out[k] = v;
    }
    return out;
  }
  function pxValuesOf(fragment: string): number[] {
    return (fragment.match(/-?\d+(?:\.\d+)?px/g) ?? []).map((s) => parseFloat(s));
  }

  it("startedFraction 主口径贯通现场（后端原始 progress 补回展示层）：未启动单列、叶子副口径、退役/legacy 分桶保留", async () => {
    mock.findSpace("p-a")!.progress = {
      state: "in_progress", label: "进行中", fraction: 0.35, totalLeaves: 20, doneLeaves: 7,
      startedFraction: 0.82, unstartedCount: 3,
    };
    await renderSpace("p-a");
    await screen.findByRole("heading", { level: 2, name: "晨光主视觉" });
    await waitFor(() => expect(screen.getByTestId("field-progress-pct").textContent).toContain("已启动工作线加权 82%"));

    const pctEl = screen.getByTestId("field-progress-pct");
    expect(pctEl.textContent).not.toContain("35%");
    expect(pctEl.textContent).toContain("完成叶子 7/20 项");
    const unstartedEl = screen.getByTestId("field-progress-unstarted");
    expect(unstartedEl.textContent).toBe("未启动 3 条");
    // 单列：独立 DOM 兄弟节点，不合并进主摘要形成未标注等式。
    expect(unstartedEl).not.toBe(pctEl);
    expect(unstartedEl.parentElement).toBe(document.getElementById("field-progress-strip"));
    expect(pctEl.textContent).not.toContain("未启动 3 条");

    fireEvent.click(document.getElementById("field-progress-strip")!);
    expect(screen.getByTestId("field-progress-drawer-main").textContent).toBe("已启动工作线加权 82%");
    expect(screen.getByTestId("field-progress-drawer-unstarted").textContent).toBe("未启动 3 条");
    const bar = screen.getByRole("progressbar", { name: /晨光总目标 目标进度 82%/ });
    expect(bar.getAttribute("aria-valuenow")).toBe("82");
    expect(bar.getAttribute("aria-valuemin")).toBe("0");
    expect(bar.getAttribute("aria-valuemax")).toBe("100");
    const detail = screen.getByTestId("field-progress-drawer-detail").textContent || "";
    expect(detail).toContain("7/20 项");
    expect(detail).toContain("副口径");
    // 退役 / legacy 分桶与计数保持原样。
    expect(screen.getByTestId("field-kr-summary").textContent).toBe("当前 2 · 已退役 2 · 历史未评审 1");
    expect(document.getElementById("field-kr-history-retired")?.getAttribute("aria-expanded")).toBe("false");
  });

  it("startedFraction 为 null 时正文与抽屉如实显示尚未启动、不伪造 0%，进度条不带假 aria-valuenow", async () => {
    mock.findSpace("p-a")!.progress = {
      state: "not_started", label: "— 尚未启动", fraction: null, totalLeaves: 0, doneLeaves: 0,
      startedFraction: null, unstartedCount: 4,
    };
    await renderSpace("p-a");
    await waitFor(() => expect(screen.getByTestId("field-progress-pct").textContent).toContain("尚未启动"));
    expect(screen.getByTestId("field-progress-pct").textContent).not.toContain("0%");
    expect(screen.getByTestId("field-progress-unstarted").textContent).toBe("未启动 4 条");

    fireEvent.click(document.getElementById("field-progress-strip")!);
    const main = screen.getByTestId("field-progress-drawer-main").textContent || "";
    expect(main).toContain("已启动工作线加权");
    expect(main).toContain("尚未启动");
    expect(main).not.toContain("0%");
    const bar = screen.getByRole("progressbar", { name: /目标进度/ });
    expect(bar.getAttribute("aria-valuenow")).toBeNull();
    expect(bar.getAttribute("aria-valuetext")).toBe("尚未启动");
    expect(bar.getAttribute("aria-label")).toContain("尚未启动");
    expect(bar.querySelector(".sf-field-progress-fill")).toBeNull();
    expect(screen.getByTestId("field-progress-drawer-unstarted").textContent).toBe("未启动 4 条");
  });

  it("旧后端无 startedFraction（undefined）时端到端回退原 fraction 加权并在 detail 标注含未启动线", async () => {
    mock.findSpace("p-a")!.progress = {
      state: "in_progress", label: "进行中", fraction: 0.4, totalLeaves: 10, doneLeaves: 4,
    };
    await renderSpace("p-a");
    await waitFor(() => expect(screen.getByTestId("field-progress-pct").textContent).toContain("加权进度 40%"));
    expect(screen.getByTestId("field-progress-pct").textContent).toContain("完成叶子 4/10 项");
    expect(screen.queryByTestId("field-progress-unstarted")).toBeNull();

    fireEvent.click(document.getElementById("field-progress-strip")!);
    expect(screen.getByTestId("field-progress-drawer-main").textContent).toBe("加权进度 40%");
    const detail = screen.getByTestId("field-progress-drawer-detail").textContent || "";
    expect(detail).toContain("含未启动线");
    expect(detail).not.toContain("工作线");
    expect(screen.getByRole("progressbar", { name: /晨光总目标 目标进度/ }).getAttribute("aria-valuenow")).toBe("40");
  });

  it("常见 6 字空间名与超长名都保留完整文本与 title/aria-label，CSS 无固定窄宽、无循环收缩、不遮挡不横溢", async () => {
    // 1) 常见 6 字空间名完整渲染，且悬停 title / aria-label 提供完整名称。
    mock.findSpace("p-a")!.name = "云间海报计划";
    await renderSpace("p-a");
    await waitFor(() => expect(screen.getByTestId("field-project-title").textContent).toBe("云间海报计划"));
    const shortText = screen.getByTestId("field-project-title");
    expect(shortText.textContent).toBe("云间海报计划");
    expect(shortText.getAttribute("title")).toBe("云间海报计划");
    const shortBtn = document.getElementById("field-space-title-btn")!;
    expect(shortBtn.getAttribute("title")).toContain("云间海报计划");
    expect(shortBtn.getAttribute("aria-label")).toContain("云间海报计划");

    // 2) 确实超长的名称：DOM 与 title/aria-label 保留完整原文（省略只交给 CSS text-overflow）。
    const longName = "云间海报计划全季主视觉延展物料品牌视觉统一提案暨年度整合传播方案".repeat(2);
    cleanup();
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-b");
    mock.findSpace("p-b")!.name = longName;
    render(<FieldSpacePage />);
    await waitFor(() => expect(screen.getByTestId("field-project-title").textContent).toBe(longName));
    const longText = screen.getByTestId("field-project-title");
    expect(longText.textContent).not.toContain("…");
    expect(longText.getAttribute("title")).toBe(longName);
    const longBtn = document.getElementById("field-space-title-btn")!;
    expect(longBtn.getAttribute("title")).toContain(longName);
    expect(longBtn.getAttribute("aria-label")).toContain(longName);

    // 3) CSS 静态契约（真实拦截“标题固定窄宽 / max-width 百分比循环”回归）：
    const assertNotNarrowFixedWidth = (selector: string) => {
      const body = cssRule(FIELD_CSS, selector);
      expect(body.length).toBeGreaterThan(0);
      const decl = parseCssDecls(body);
      for (const prop of ["width", "max-width", "flex", "flex-basis"]) {
        const raw = decl[prop];
        if (raw === undefined) continue;
        for (const px of pxValuesOf(raw)) {
          expect({ selector, prop, px, ok: px >= 480 }).toEqual({ selector, prop, px, ok: true });
        }
      }
      return decl;
    };

    const btnDecl = assertNotNarrowFixedWidth(".sf-field-title-btn");
    expect(btnDecl["max-width"]).toBeTruthy();
    expect(btnDecl["max-width"]).not.toBe("100%");

    const textDecl = assertNotNarrowFixedWidth(".sf-field-title-text");
    expect(textDecl["text-overflow"]).toContain("ellipsis");
    expect(textDecl.overflow).toBe("hidden");
    expect(textDecl["white-space"]).toBe("nowrap");
    expect(textDecl["min-width"]).toBe("0");

    const h1Decl = assertNotNarrowFixedWidth(".sf-field-title");
    expect(h1Decl.display).toContain("flex");
    expect(h1Decl["min-width"]).toBe("0");

    const swDecl = assertNotNarrowFixedWidth(".sf-field-title-switcher");
    expect(swDecl["max-width"]).toBe("100%");
    expect(swDecl["min-width"]).toBe("0");

    const headDecl = parseCssDecls(cssRule(FIELD_CSS, ".sf-field-head"));
    expect(headDecl["flex-wrap"]).toBe("wrap");
    expect(cssRule(FIELD_CSS, ".sf-field-root")).toContain("overflow: hidden");
  });
});

describe("m6x-field · 项目资料凭据关系与「打开密码与凭证」（p1-cred-field）", () => {
  function parseDecls(ruleBody: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const part of ruleBody.split(";")) {
      const idx = part.indexOf(":");
      if (idx < 0) continue;
      const k = part.slice(0, idx).trim().toLowerCase();
      const v = part.slice(idx + 1).trim();
      if (k) out[k] = v;
    }
    return out;
  }
  function mediaBody(source: string, query: string): string {
    const at = source.indexOf(query);
    if (at < 0) return "";
    const open = source.indexOf("{", at);
    let depth = 0;
    for (let i = open; i < source.length; i += 1) {
      if (source[i] === "{") depth += 1;
      else if (source[i] === "}") {
        depth -= 1;
        if (depth === 0) return source.slice(open + 1, i);
      }
    }
    return "";
  }

  async function openFilesForCred(over?: {
    onOpenCredentials?: () => void;
    onOpenSettings?: (section?: string, anchor?: string) => void;
    beforeRender?: (backend: ReturnType<typeof makeBackend>) => void;
  }): Promise<{ backend: ReturnType<typeof makeBackend>; container: HTMLElement }> {
    const backend = makeBackend();
    over?.beforeRender?.(backend);
    vi.stubGlobal("fetch", backend.fetchMock);
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const utils = render(
      <FieldSpacePage onOpenCredentials={over?.onOpenCredentials} onOpenSettings={over?.onOpenSettings} />,
    );
    await screen.findByRole("heading", { level: 2, name: "晨光短片主视觉" });
    fireEvent.click(document.getElementById("field-tab-files")!);
    await screen.findByRole("heading", { level: 2, name: "项目资料" });
    await waitFor(() => expect(utils.container.querySelector('[data-item-id="lib-cred"]')).toBeTruthy());
    return { backend, container: utils.container };
  }

  function credFeedbackText(): string {
    return document.querySelector<HTMLElement>(".sf-field-root .sf-feedback")?.textContent ?? "";
  }

  it("关系说明区与最新设计：sf-field-cred-* 令牌覆盖 15px 下限与窄宽约束，页面无旧设置去向", async () => {
    const { container } = await openFilesForCred();
    const callout = container.querySelector(".sf-field-cred-callout") as HTMLElement;
    expect(callout).toBeTruthy();
    expect(callout.getAttribute("aria-label")).toBe("凭据与项目资料关系");
    expect(callout.getAttribute("role")).toBe("note");
    const claim = callout.textContent || "";
    expect(claim).toContain("凭据与项目资料关系");
    expect(claim).toContain("全局凭据 · 仅引用");
    expect(claim).toContain("只登记凭据引用");
    expect(claim).toContain("全局凭据库");
    expect(claim).toContain("读取审计");
    expect(claim).toContain("明文不会进入现场资料");
    expect(claim).toContain("页面缓存");
    expect(claim).toContain("记忆");
    expect(claim).toContain("密码与凭证");
    const pageText = container.textContent || "";
    expect(pageText).not.toContain("去设置管理");
    expect(pageText).not.toContain("资料与存储");
    expect(pageText).not.toContain("设置 → 资料");
    expect(container.querySelector(".sf-field-cred-badge")?.textContent).toContain("全局凭据 · 仅引用");

    // 新样式：类存在、全部字号不小于 15px、窄宽有换行/断词/最小宽约束与响应式规则。
    const selectors = [
      ".sf-field-cred-callout",
      ".sf-field-cred-callout-main",
      ".sf-field-cred-callout-head",
      ".sf-field-cred-callout-title",
      ".sf-field-cred-callout-text",
      ".sf-field-cred-badge",
      ".sf-field-cred-detail",
      ".sf-field-cred-detail-head",
      ".sf-field-cred-empty",
    ];
    for (const selector of selectors) {
      const body = cssRule(FIELD_CSS, selector);
      expect({ selector, present: body.length > 0 }).toEqual({ selector, present: true });
      for (const m of body.matchAll(/font-size\s*:\s*([^;]+);/g)) {
        const px = parseFloat(m[1]!);
        expect({ selector, fontSize: px, ok: px >= 15 }).toEqual({ selector, fontSize: px, ok: true });
      }
    }
    const calloutDecl = parseDecls(cssRule(FIELD_CSS, ".sf-field-cred-callout"));
    expect(calloutDecl.display).toContain("flex");
    expect(calloutDecl["flex-wrap"]).toBe("wrap");
    expect(calloutDecl["min-width"]).toBe("0");
    const calloutTextDecl = parseDecls(cssRule(FIELD_CSS, ".sf-field-cred-callout-text"));
    expect(calloutTextDecl["overflow-wrap"]).toBe("anywhere");
    expect(calloutTextDecl["font-size"]).toBe("15px");
    const badgeDecl = parseDecls(cssRule(FIELD_CSS, ".sf-field-cred-badge"));
    expect(badgeDecl["max-width"]).toBe("100%");
    expect(badgeDecl["font-size"]).toBe("15px");
    const headDecl = parseDecls(cssRule(FIELD_CSS, ".sf-field-cred-callout-head"));
    expect(headDecl["flex-wrap"]).toBe("wrap");
    expect(headDecl["min-width"]).toBe("0");
    const emptyDecl = parseDecls(cssRule(FIELD_CSS, ".sf-field-cred-empty"));
    expect(emptyDecl["overflow-wrap"]).toBe("anywhere");
    expect(emptyDecl["min-width"]).toBe("0");
    const detailHead = parseDecls(cssRule(FIELD_CSS, ".sf-field-cred-detail-head"));
    expect(detailHead["flex-wrap"]).toBe("wrap");
    // 窄宽响应式：1080 断点内同样为新增类让出内边距与对齐。
    const narrow = mediaBody(FIELD_CSS, "@media (max-width: 1080px)");
    expect(narrow).toContain(".sf-field-cred-callout");
    expect(narrow).toContain(".sf-field-cred-detail-head");
    expect(narrow).toContain(".sf-field-cred-empty");
    // 浅/深色共用语义令牌，无难读硬编码前景色。
    expect(cssRule(FIELD_CSS, ".sf-field-cred-callout-text")).toContain("var(--sf-ink-2, var(--fld-ink-2))");
  });

  it("凭据详情：全局凭据 · 仅引用 → 打开密码与凭证只走 onOpenCredentials，旧设置不再调用，详情无明文、绝不调 reveal；授权 / 空授权计脏守卫 / 解绑仍生效", async () => {
    const credCalls: number[] = [];
    const settingsCalls: Array<[string | undefined, string | undefined]> = [];
    const CANARY = "plaintext-canary-credential-never-render";
    const { backend, container } = await openFilesForCred({
      onOpenCredentials: () => credCalls.push(1),
      onOpenSettings: (section, anchor) => settingsCalls.push([section, anchor]),
      beforeRender: (b) => {
        const item = b.spaces[0]!.library.items.find((i: any) => i.id === "lib-cred");
        item.secret = CANARY;
        item.secretValue = CANARY;
        item.plaintext = CANARY;
      },
    });

    fireEvent.click(container.querySelector('[data-item-id="lib-cred"]')!);
    const panel = await screen.findByRole("region", { name: "图床发布凭据" });
    expect(within(panel).getByText("全局凭据 · 仅引用")).toBeTruthy();
    expect(within(panel).getByText("凭据引用")).toBeTruthy();
    expect(within(panel).queryByText("凭据说明")).toBeNull();
    const text = panel.textContent || "";
    expect(text).toContain("这是凭据类资料");
    expect(text).toContain("全局凭据库");
    expect(text).toContain("本现场只登记引用");
    expect(text).toContain("明文");
    expect(text).toContain("页面缓存");
    expect(text).toContain("记忆");
    expect(text).toContain("密码与凭证");
    expect(text).not.toContain("去设置管理");
    expect(text).not.toContain("资料与存储");
    // 明文（即便夹具夹带 secret 字段）绝不进入详情、整页 DOM 或页面缓存快照。
    expect(text).not.toContain(CANARY);
    expect(document.body.textContent || "").not.toContain(CANARY);
    expect(document.documentElement.innerHTML).not.toContain(CANARY);

    // 主操作只走 onOpenCredentials；旧设置回调永不触发。
    const openBtn = within(panel).getByRole("button", { name: /打开密码与凭证/ });
    fireEvent.click(openBtn);
    expect(credCalls).toEqual([1]);
    expect(settingsCalls).toEqual([]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.getElementById("credential-library")).toBeNull();
    expect(document.querySelector('[data-setting-anchor="credential-library"]')).toBeNull();

    // 按会话授权仍生效。
    fireEvent.click(within(panel).getByRole("button", { name: "画面组 · 视觉伙伴" }));
    fireEvent.click(within(panel).getByRole("button", { name: "保存授权" }));
    await waitFor(() => expect(backend.calls.some((c) => c.body?.action === "grant")).toBe(true));
    const grantCall = backend.calls.find((c) => c.body?.action === "grant")!;
    expect(grantCall.body).toEqual({
      action: "grant", projectId: "p-a", id: "lib-cred", version: 3,
      readers: [{ sessionUid: "s-a-work", botId: "bot-a-work", membershipId: "m-a-work" }],
    });
    await waitFor(() => expect(within(panel).getByText(/已授权给：画面组 · 视觉伙伴/)).toBeTruthy());

    // 已保存后取消勾选成空名单 = 与真实基线不同 → 未保存守卫拦截切镜头；勾回基线即恢复自由。
    await waitFor(() =>
      expect(within(panel).getByRole("button", { name: "画面组 · 视觉伙伴" }).getAttribute("aria-pressed")).toBe("true"),
    );
    fireEvent.click(within(panel).getByRole("button", { name: "画面组 · 视觉伙伴" }));
    expect(within(panel).getByRole("button", { name: "画面组 · 视觉伙伴" }).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(document.getElementById("field-tab-active")!);
    const guard = await screen.findByRole("dialog");
    expect(within(guard).getByText("还有没提交的草稿")).toBeTruthy();
    fireEvent.click(within(guard).getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const panelAgain = screen.getByRole("region", { name: "图床发布凭据" });
    fireEvent.click(within(panelAgain).getByRole("button", { name: "画面组 · 视觉伙伴" }));
    expect(within(panelAgain).getByRole("button", { name: "画面组 · 视觉伙伴" }).getAttribute("aria-pressed")).toBe("true");

    // 解除关联仍走真实 unlink，成功后凭据从本现场资料目录移除，明细面板关闭。
    fireEvent.click(within(panelAgain).getByRole("button", { name: "解除关联" }));
    await waitFor(() => expect(backend.calls.some((c) => c.body?.action === "unlink")).toBe(true));
    const unlinkCall = backend.calls.find((c) => c.body?.action === "unlink")!;
    expect(unlinkCall.body).toMatchObject({ action: "unlink", projectId: "p-a", id: "lib-cred" });
    await waitFor(() => expect(container.querySelector('[data-item-id="lib-cred"]')).toBeNull());
    await waitFor(() => expect(screen.queryByRole("region", { name: "图床发布凭据" })).toBeNull());
    // 全程绝不 reveal，且没有任何请求带上 canary 明文。
    expect(backend.calls.some((c) => c.path.includes("/library/reveal"))).toBe(false);
    expect(backend.calls.some((c) => JSON.stringify(c.body ?? "").includes(CANARY))).toBe(false);
    expect(credCalls).toEqual([1]);
    expect(settingsCalls).toEqual([]);
  });

  it("无回调时点「打开密码与凭证」如实提示到顶部「记忆」→「密码与凭证」，绝不跳旧设置", async () => {
    const settingsCalls: Array<[string | undefined, string | undefined]> = [];
    const { backend, container } = await openFilesForCred({
      onOpenSettings: (section, anchor) => settingsCalls.push([section, anchor]),
    });
    fireEvent.click(container.querySelector('[data-item-id="lib-cred"]')!);
    const panel = await screen.findByRole("region", { name: "图床发布凭据" });
    fireEvent.click(within(panel).getByRole("button", { name: /打开密码与凭证/ }));
    await waitFor(() => expect(credFeedbackText()).toContain("顶部「记忆」→「密码与凭证」"));
    expect(credFeedbackText()).toContain("打开全局凭据库");
    const feedback = document.querySelector<HTMLElement>(".sf-field-root .sf-feedback")!;
    expect(feedback.getAttribute("data-tone")).toBe("danger");
    expect(feedback.querySelector('[role="alert"]')).toBeTruthy();
    expect(settingsCalls).toEqual([]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.getElementById("credential-library")).toBeNull();
    expect(document.querySelector('[data-setting-anchor="credential-library"]')).toBeNull();
    // 无回调时只提示，不发出任何非 GET 请求（绝不修改全局凭据/设置）。
    expect(backend.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
  });

  it("关联凭据空态与说明指向「记忆 → 密码与凭证」并给打开入口；编辑资料与不支持设备文案统一去向", async () => {
    const credCalls: number[] = [];
    const settingsCalls: Array<[string | undefined, string | undefined]> = [];
    const { backend } = await openFilesForCred({
      onOpenCredentials: () => credCalls.push(1),
      onOpenSettings: (section, anchor) => settingsCalls.push([section, anchor]),
    });

    // 非空态：列表只给元信息，底部说明指向记忆并带打开入口。
    fireEvent.click(document.getElementById("field-lib-link-btn")!);
    let dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("全局发布凭据")).toBeTruthy();
    expect(within(dialog).getByText(/只登记引用/)).toBeTruthy();
    expect(within(dialog).getByText(/记忆 → 密码与凭证/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: /打开密码与凭证/ }));
    expect(credCalls).toEqual([1]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(settingsCalls).toEqual([]);

    // 空态：全局凭据库为空时给出新文案与唯一打开入口，走回调而非旧设置。
    backend.globalCreds.length = 0;
    fireEvent.click(document.getElementById("field-lib-link-btn")!);
    dialog = await screen.findByRole("dialog");
    const emptyBox = await within(dialog).findByTestId("field-link-credential-empty");
    expect(emptyBox.textContent).toContain("全局凭据库里还没有可关联的凭据");
    expect(emptyBox.textContent).toContain("记忆 → 密码与凭证");
    expect(emptyBox.textContent).not.toContain("资料与存储");
    expect(emptyBox.textContent).not.toContain("去设置管理");
    fireEvent.click(within(dialog).getByRole("button", { name: /打开密码与凭证/ }));
    expect(credCalls).toEqual([1, 1]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(settingsCalls).toEqual([]);

    // 编辑资料弹窗：凭据去向统一到记忆 → 密码与凭证。
    fireEvent.click(document.getElementById("field-lib-new-btn")!);
    dialog = await screen.findByRole("dialog");
    const editorHint = within(dialog).getByText(/不要填在资料里/);
    expect(editorHint.textContent).toContain("记忆 → 密码与凭证");
    expect(editorHint.textContent).not.toContain("资料与存储");
    expect(editorHint.textContent).not.toContain("去设置管理");
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // 不支持设备提示：凭据去向统一到记忆 → 密码与凭证。
    cleanup();
    clearSuperfishCache();
    const second = await openFilesForCred({
      beforeRender: (b) => {
        b.spaces[0]!.library.supported = false;
      },
    });
    const notice = second.container.querySelector(".sf-field-art-notice") as HTMLElement;
    expect(notice).toBeTruthy();
    expect(notice.textContent).toContain("当前设备暂不支持本机凭据加密保护");
    expect(notice.textContent).toContain("记忆 → 密码与凭证");
    expect(notice.textContent).not.toContain("资料与存储");
  });

  it("全员可读（shared=true）的凭据不误报为无人授权：全员视为已授权基线，改为指定会话保存后才收窄", async () => {
    const { backend, container } = await openFilesForCred({
      beforeRender: (b) => {
        const item = b.spaces[0]!.library.items.find((i: any) => i.id === "lib-cred");
        item.links[0].shared = true;
        item.links[0].readers = [];
      },
    });

    fireEvent.click(container.querySelector('[data-item-id="lib-cred"]')!);
    const panel = await screen.findByRole("region", { name: "图床发布凭据" });
    // shared 的真实语义是「项目内全部成员会话可读取明文」，绝不是「还没有授权给任何会话」。
    expect(panel.textContent).toContain("当前为全员可读：项目内全部成员会话可读取明文");
    expect(panel.textContent).not.toContain("还没有授权给任何会话");
    const pmChip = within(panel).getByRole("button", { name: "统筹间 · 制片阿鲸" });
    const workChip = within(panel).getByRole("button", { name: "画面组 · 视觉伙伴" });
    expect(pmChip.getAttribute("aria-pressed")).toBe("true");
    expect(workChip.getAttribute("aria-pressed")).toBe("true");
    // 尚未改动名单时不能一键把全员可读改成空名单。
    const saveBtn = within(panel).getByRole("button", { name: "保存授权" }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
    expect(panel.textContent).toContain("保存后改为仅指定会话，全员可读随之取消");

    // 取消勾选一个会话 → 产生草稿（与全员基线不同）→ 保存授权才可用。
    fireEvent.click(pmChip);
    expect(pmChip.getAttribute("aria-pressed")).toBe("false");
    expect(saveBtn.disabled).toBe(false);
    fireEvent.click(saveBtn);
    await waitFor(() => expect(backend.calls.some((c) => c.body?.action === "grant")).toBe(true));
    const grantCall = backend.calls.find((c) => c.body?.action === "grant")!;
    expect(grantCall.body).toEqual({
      action: "grant", projectId: "p-a", id: "lib-cred", version: 3,
      readers: [{ sessionUid: "s-a-work", botId: "bot-a-work", membershipId: "m-a-work" }],
    });
    // 保存后后端 shared 已变 false，界面如实回到按会话授权名单。
    await waitFor(() =>
      expect(within(panel).getByText(/已授权给：画面组 · 视觉伙伴/)).toBeTruthy(),
    );
    expect(panel.textContent).not.toContain("当前为全员可读");
    expect(panel.textContent).not.toContain("还没有授权给任何会话");
    expect(backend.spaces[0]!.library.items.find((i: any) => i.id === "lib-cred").links[0].shared).toBe(false);
    // 没有触发 reveal，也没有任何保存动作带上明文。
    expect(backend.calls.some((c) => c.path.includes("/library/reveal"))).toBe(false);
  });
});
