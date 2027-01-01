// @vitest-environment jsdom
/**
 * m6x-cred-crosspage-r7 — 凭据跨页一致性回归（真实组件渲染，不是常量/数据模型单测）：
 *  1. 右栏「资料管理」弹窗里的项目凭据必须露出「管理凭据」并可点，点击后关闭弹窗并沿用既有导航映射
 *     落到「记忆 → 密码与凭证」；不新增路由，不把凭据移出记忆。
 *  2. 右栏凭据行 shared=true 如实显示「项目共享」，不再提供逐个授权；没有当前会话时
 *     「授权本会话使用」禁用并给出看得懂的原因，点击不发起请求。
 *  3. shared=true 的「指定会话」基线与现场 FieldLibraryLens 完全一致：全部项目成员（即使后端只保留
 *     author 的 readers 行）；未改动不能保存，显式取消勾选后才收窄；shared=false 的初始名单同样
 *     未改不可保存，显式全不选才提交空名单。
 *  4. 只使用合成凭据元数据和假 API，不出现明文凭据、不调用 reveal；
 *     项目侧（右栏资料管理）也不得挂载 ProtectedValue 的 warm 明文路径。
 */
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MaterialsPane } from "../src/client/sidebar-rail/materials-workbench.tsx";
import { LibraryDetails } from "../src/client/pages/projects/LibraryDetails.tsx";
import { FieldLibraryLens } from "../src/client/field/FieldLibraryLens.tsx";
import { getLibraryStore, resetLibraryStores } from "../src/client/library-core/store.ts";
import { mapSoulNavTarget } from "../src/client/stage-n1/shell/soulNavMapper.ts";
import { clearDeepLinkQueue, onSfNavigateEvent, type SfNavTarget } from "../src/client/platform/navigator.ts";
import { clearRememberedViewTabs, type SidebarRailState } from "../src/client/sidebar-rail/state.ts";
import type { LibraryReader, LibrarySnapshot } from "../src/domain/library.ts";
import type { FieldSpaceActions, SpaceLocalState } from "../src/client/field/types.ts";

configure({ asyncUtilTimeout: 6000 });

afterEach(() => {
  cleanup();
  clearRememberedViewTabs();
  resetLibraryStores();
  clearDeepLinkQueue();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.querySelectorAll("[data-sf-portal-root]").forEach((el) => el.remove());
});

// ── fetch / envelope helpers ──────────────────────────────────────────────────

const TS = "2026-12-31T00:00:00.000Z";
const CANARY = "占位演示口令-R7-不应进入页面";

function envelope(data: unknown): string {
  return JSON.stringify({ ok: true, data, error: null, meta: { ts: TS, durationMs: 0 } });
}
function errorEnvelope(code: string, message: string): string {
  return JSON.stringify({ ok: false, data: null, error: { code, message }, meta: { ts: TS, durationMs: 0 } });
}
function textRes(status: number, body: string): Response {
  return { ok: status >= 200 && status < 300, status, text: async () => body } as unknown as Response;
}
const okRes = (data: unknown, status = 200): Response => textRes(status, envelope(data));
const failRes = (code: string, message: string, status = 500): Response =>
  textRes(status, errorEnvelope(code, message));

interface Call { readonly url: string; readonly method: string; readonly body: unknown }
type FetchHandler = (url: string, init: RequestInit | undefined, method: string, body: unknown) => Response | undefined;

function installFetch(handler: FetchHandler): { calls: Call[] } {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    calls.push({ url, method, body });
    // SfLoading 挂载时会静默 GET /loading-tips，与业务接口分开路由。
    if (url.includes("/loading-tips")) return failRes("NOT_FOUND", "not found", 404);
    const handled = handler(url, init, method, body);
    if (handled !== undefined) return handled;
    return failRes("TEST_UNHANDLED", `unhandled ${method} ${url}`, 404);
  }));
  return { calls };
}

// Node 24 shadows jsdom's window.localStorage with an unavailable built-in (same shim as v3-fb-r49).
function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear() { data.clear(); },
    getItem(key) { return data.has(key) ? (data.get(key) as string) : null; },
    key(index) { return Array.from(data.keys())[index] ?? null; },
    removeItem(key) { data.delete(key); },
    setItem(key, value) { data.set(String(key), String(value)); },
  };
}

beforeEach(() => {
  const storage = memoryStorage();
  Object.defineProperty(window, "localStorage", { value: storage, configurable: true });
  try { Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true }); } catch { /* window === globalThis */ }
  localStorage.clear();
});

// ── synthetic library fixtures (metadata only) ───────────────────────────────

interface MemberFixture { readonly projectId: string; readonly name: string; readonly sessionUid: string; readonly botId: string; readonly membershipId: string }
const MEMBERS: readonly MemberFixture[] = [
  { projectId: "p1", name: "统筹间 · 制片阿鲸", sessionUid: "s-pm", botId: "b-pm", membershipId: "m-pm" },
  { projectId: "p1", name: "画面组 · 视觉伙伴", sessionUid: "s-work", botId: "b-work", membershipId: "m-work" },
  { projectId: "p1", name: "声音组 · 音效伙伴", sessionUid: "s-sound", botId: "b-sound", membershipId: "m-sound" },
];

function readerOf(member: MemberFixture, extra: Partial<LibraryReader> = {}): LibraryReader {
  return { sessionUid: member.sessionUid, botId: member.botId, membershipId: member.membershipId, ...extra };
}

function credentialItem(over: Record<string, unknown> = {}) {
  return {
    id: "c1", version: 3, kind: "credential", title: "图床发布凭据", state: "active",
    source: "owner", sessionId: null, botId: null, updatedAt: TS,
    environment: "生产", location: "vault://credentials/c1", note: "只登记元信息", account: "svc_account",
    links: [], ...over,
  };
}

function snapshotOf(items: unknown[], over: Record<string, unknown> = {}) {
  return {
    items, projects: [{ projectId: "p1", name: "项目一" }], members: [...MEMBERS], supported: true, sources: [], ...over,
  };
}

function sharedCredential(over: Record<string, unknown> = {}) {
  return credentialItem({
    id: "c1", title: "图床发布凭据",
    // 后端 share 只保留 author 的 readers 行；真实语义仍是「项目内全部成员会话可读」。
    links: [{ projectId: "p1", name: "项目一", shared: true, readers: [readerOf(MEMBERS[0]!, { author: true })] }],
    ...over,
  });
}

function railState(sessionUid: string | null, projectId: string | null = "p1"): SidebarRailState {
  return {
    sessionUid, viewTab: "materials",
    context: projectId === null ? null : {
      sessionUid: sessionUid ?? "", hostSessionId: "h1", sessionTitle: "会话一", projectId, projectName: "项目一",
      botId: "b-pm", botName: "小鲸", role: "worker", roleLabel: "执行", streamId: "st1", executorLabel: "本机",
      mountedFunctions: [], pendingCount: 0,
    },
  } as unknown as SidebarRailState;
}

async function seedRailLibrary(items: unknown[], over: Record<string, unknown> = {}) {
  const snapshot = snapshotOf(items, over);
  const lib = {
    snapshot: vi.fn(async () => snapshot),
    mutate: vi.fn(async () => ({ saved: true as const, id: "x" })),
    source: vi.fn(async () => ({ title: "", text: "", truncated: false })),
    authorizeForSession: vi.fn(async () => ({ ok: true, message: "已授权本会话使用该凭据。", credentialExposed: false as const })),
  };
  resetLibraryStores();
  const store = getLibraryStore("p1", { client: lib as never });
  await store.ensureLoaded();
  return { lib, snapshot, store };
}

function detailProps(item: unknown, over: Record<string, unknown> = {}): ComponentProps<typeof LibraryDetails> {
  return {
    item: item as never, projectId: "p1", members: [...MEMBERS] as never,
    projects: [{ projectId: "p1", name: "项目一" }], busy: false, supported: true,
    edit: vi.fn(), notice: vi.fn(), submit: vi.fn(), back: vi.fn(),
    ...over,
  } as ComponentProps<typeof LibraryDetails>;
}

const BASE_LOCAL: SpaceLocalState = {
  sceneTab: "files", selectedOutcomeId: null, selectedVersionByOutcome: {}, noteDrafts: {}, noteModes: {},
  noteTargetsByOutcome: {}, annotationDrafts: {}, goalDraft: null, settingsDraft: null, settingsAnchor: null,
  commissionDraft: null, prefillBotId: null, grantSelectionByItem: {}, libraryEditor: null,
  pendingSelection: null, missingTarget: null, scrollTop: 0,
};

function LensHarness({ notices }: { notices: Array<{ tone: string; message: string }> }) {
  const [local, setLocal] = useState<SpaceLocalState>(BASE_LOCAL);
  const actions = {
    patchLocal: (patch: Partial<SpaceLocalState> | ((prev: SpaceLocalState) => Partial<SpaceLocalState>)) => {
      setLocal((prev) => ({ ...prev, ...(typeof patch === "function" ? patch(prev) : patch) }));
    },
    guardedPatchLocal: vi.fn(),
    setNotice: (tone: "ok" | "error", message: string) => { notices.push({ tone, message }); },
  } as unknown as FieldSpaceActions;
  return (
    <FieldLibraryLens
      projectId="p1"
      projectName="项目一"
      isActive
      local={local}
      actions={actions}
      onNotice={(tone, message) => { notices.push({ tone, message }); }}
    />
  );
}

// ── 1. 右栏凭据行：真实状态与授权可用性 ─────────────────────────────────────

describe("右栏凭据行：真实状态与授权可用性", () => {
  it("shared=true 如实显示项目共享且不再给逐个授权按钮；shared=false 显示真实访问范围并可授权", async () => {
    const shared = credentialItem({
      id: "c-shared", title: "共享凭据",
      links: [{ projectId: "p1", name: "项目一", shared: true, readers: [readerOf(MEMBERS[0]!, { author: true })] }],
    });
    const restricted = credentialItem({
      id: "c-session", title: "指定会话凭据",
      links: [{ projectId: "p1", name: "项目一", shared: false, readers: [readerOf(MEMBERS[1]!)] }],
    });
    const personal = credentialItem({ id: "c-own", title: "仅本人凭据", links: [] });
    const { lib } = await seedRailLibrary([shared, restricted, personal]);
    render(<MaterialsPane store={{} as never} state={railState("s-pm")} />);

    const sharedCard = await screen.findByLabelText("资料-c-shared");
    fireEvent.click(sharedCard.querySelector(".sfr-material-head")!);
    const sharedText = within(sharedCard).getByTestId("material-credential-shared-c-shared");
    expect(sharedText.textContent).toContain("项目共享");
    expect(sharedText.textContent).toContain("全体成员会话");
    expect(within(sharedCard).queryByRole("button", { name: "授权本会话使用" })).toBeNull();
    expect(sharedCard.textContent).not.toContain("可在上方授权本会话使用");
    expect(lib.authorizeForSession).not.toHaveBeenCalled();

    const restrictedCard = screen.getByLabelText("资料-c-session");
    fireEvent.click(restrictedCard.querySelector(".sfr-material-head")!);
    expect(restrictedCard.textContent).toContain("凭据仅显示元信息，可在上方授权本会话使用。");
    expect(within(restrictedCard).getByTestId("material-credential-scope-c-session").textContent).toContain("指定会话");
    const authorize = within(restrictedCard).getByRole("button", { name: "授权本会话使用" }) as HTMLButtonElement;
    expect(authorize.disabled).toBe(false);
    fireEvent.click(authorize);
    await waitFor(() => expect(lib.authorizeForSession).toHaveBeenCalledWith("c-session", "s-pm"));

    const personalCard = screen.getByLabelText("资料-c-own");
    fireEvent.click(personalCard.querySelector(".sfr-material-head")!);
    expect(within(personalCard).getByTestId("material-credential-scope-c-own").textContent).toContain("仅本人");
  });

  it("无当前会话：授权按钮禁用并说明原因，点击不发起授权", async () => {
    const personal = credentialItem({ id: "c-own", title: "仅本人凭据", links: [] });
    const { lib } = await seedRailLibrary([personal]);
    render(<MaterialsPane store={{} as never} state={railState(null, "p1")} />);

    const card = await screen.findByLabelText("资料-c-own");
    fireEvent.click(card.querySelector(".sfr-material-head")!);
    const authorize = within(card).getByRole("button", { name: "授权本会话使用" }) as HTMLButtonElement;
    expect(authorize.disabled).toBe(true);
    const reason = within(card).getByTestId("material-credential-no-session-c-own");
    expect(reason.textContent).toContain("当前没有绑定会话");
    expect(reason.textContent).toContain("请先在右栏绑定或选择一个会话");
    expect(authorize.getAttribute("aria-describedby")).toBe(reason.id);
    fireEvent.click(authorize);
    await Promise.resolve();
    expect(lib.authorizeForSession).not.toHaveBeenCalled();
  });
});

// ── 2. 右栏资料管理：管理凭据直达 ──────────────────────────────────────────

describe("右栏资料管理：项目凭据可直达「记忆 → 密码与凭证」", () => {
  it("从右栏「管理」打开资料管理 → 凭据详情「管理凭据」可见可点 → 关闭弹窗并走既有导航映射", async () => {
    const shared = sharedCredential({ secret: CANARY });
    const snapshot = snapshotOf([shared]);
    const { calls } = installFetch((url, _init, method) => {
      if (url.includes("/library/warm")) return okRes({ warmed: true });
      if (url === "/superfish/api/library?projectId=p1" && method === "GET") return okRes(snapshot);
      return undefined;
    });
    await seedRailLibrary([shared]);
    const events: SfNavTarget[] = [];
    const off = onSfNavigateEvent((target) => events.push(target));
    try {
      render(<MaterialsPane store={{} as never} state={railState("s-pm")} />);
      await screen.findByLabelText("资料-c1");
      fireEvent.click(screen.getByRole("button", { name: "打开完整资料管理台" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(await within(dialog).findByRole("button", { name: /图床发布凭据/ }));
      const manage = await within(dialog).findByRole("button", { name: "管理凭据" });
      expect((manage as HTMLButtonElement).disabled).toBe(false);
      expect(dialog.textContent).toContain("项目共享");

      fireEvent.click(manage);
      await waitFor(() => expect(events).toHaveLength(1));
      expect(events[0]).toEqual({ type: "settings", section: "storage", anchor: "credential-library" });
      expect(mapSoulNavTarget(events[0]!, 9)).toEqual({ tab: "knowledge", memoryNav: { lens: "credentials", seq: 9 } });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(calls.some((c) => c.method === "GET" && c.url === "/superfish/api/library?projectId=p1")).toBe(true);
      expect(calls.some((c) => c.url.includes("/library/warm"))).toBe(false);
      expect(calls.some((c) => c.url.includes("/library/reveal"))).toBe(false);
      expect(calls.some((c) => c.method === "POST" && c.url === "/superfish/api/library")).toBe(false);
      expect(document.body.textContent || "").not.toContain(CANARY);
    } finally {
      off();
    }
  });
});

// ── 3. LibraryDetails「指定会话」：shared 初始基线统一且不误收窄 ────────────

describe("LibraryDetails「指定会话」：shared=true 初始基线统一且不误收窄", () => {
  it("全局 LibraryDetails（projectId 缺省）：默认全选全部项目成员，未改不可保存；取消勾选后只提交所选会话", async () => {
    installFetch((url) => (url.includes("/library/warm") ? okRes({ warmed: true }) : undefined));
    const submit = vi.fn();
    render(<LibraryDetails {...detailProps(sharedCredential(), { projectId: undefined, submit })} />);
    expect(screen.getByText("项目共享")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "指定会话" }));
    const dialog = await screen.findByRole("dialog");
    const boxes = within(dialog).getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes).toHaveLength(3);
    expect(boxes.map((box) => box.checked)).toEqual([true, true, true]);
    expect(dialog.textContent).toContain("当前为全员可读");
    expect(dialog.textContent).toContain("取消勾选不需要的会话并保存后，才会改为仅指定会话可访问");
    expect(dialog.textContent).toContain("未改动直接关闭不会改变现有权限");
    const unchanged = within(dialog).getByRole("button", { name: "尚未更改" }) as HTMLButtonElement;
    expect(unchanged.disabled).toBe(true);
    fireEvent.click(unchanged);
    await Promise.resolve();
    expect(submit).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("checkbox", { name: "画面组 · 视觉伙伴" }));
    expect(dialog.textContent).toContain("保存后改为仅指定会话可访问");
    expect(dialog.textContent).toContain("保存后将取消全员共享；未勾选的会话不能再读取这份凭据。");
    const save = within(dialog).getByRole("button", { name: "授权所选会话" }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith({
      action: "grant", id: "c1", projectId: "p1", version: 3,
      readers: [
        { sessionUid: "s-pm", botId: "b-pm", membershipId: "m-pm" },
        { sessionUid: "s-sound", botId: "b-sound", membershipId: "m-sound" },
      ],
    });
    expect("shared" in (submit.mock.calls[0]![0] as object)).toBe(false);
  });

  it("资料弹窗 LibraryDetails（projectId=p1）：初始勾选与真实 readers 一致，未改不可保存；显式全不选才提交空名单", async () => {
    installFetch((url) => (url.includes("/library/warm") ? okRes({ warmed: true }) : undefined));
    const submit = vi.fn();
    const item = credentialItem({
      id: "c1", links: [{ projectId: "p1", name: "项目一", shared: false, readers: [readerOf(MEMBERS[1]!)] }],
    });
    render(<LibraryDetails {...detailProps(item, { submit })} />);
    fireEvent.click(screen.getByRole("button", { name: "指定会话" }));
    const dialog = await screen.findByRole("dialog");
    const pm = within(dialog).getByRole("checkbox", { name: "统筹间 · 制片阿鲸" }) as HTMLInputElement;
    const work = within(dialog).getByRole("checkbox", { name: "画面组 · 视觉伙伴" }) as HTMLInputElement;
    const sound = within(dialog).getByRole("checkbox", { name: "声音组 · 音效伙伴" }) as HTMLInputElement;
    expect([pm.checked, work.checked, sound.checked]).toEqual([false, true, false]);
    expect(dialog.textContent).toContain("未改动直接关闭不会改变现有权限");
    const unchanged = within(dialog).getByRole("button", { name: "尚未更改" }) as HTMLButtonElement;
    expect(unchanged.disabled).toBe(true);
    fireEvent.click(unchanged);
    expect(submit).not.toHaveBeenCalled();

    // 显式取消已授权的唯一会话 → 空名单（明确改动，用户有意图地收窄）。
    fireEvent.click(work);
    const saveEmpty = within(dialog).getByRole("button", { name: "仅本人可访问" }) as HTMLButtonElement;
    expect(saveEmpty.disabled).toBe(false);
    fireEvent.click(saveEmpty);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith({ action: "grant", id: "c1", projectId: "p1", version: 3, readers: [] });
  });
});

// ── 4. shared=true 跨页一致：资料弹窗与现场 FieldLibraryLens ────────────────

describe("shared=true 跨页一致：资料弹窗与现场 FieldLibraryLens", () => {
  it("同一夹具：两处初始勾选均为全部项目成员、未改不可保存；取消同一成员后两处 grant 载荷相同", async () => {
    const shared = sharedCredential();

    // —— 资料弹窗 LibraryDetails（projectId=p1）——
    installFetch((url) => (url.includes("/library/warm") ? okRes({ warmed: true }) : undefined));
    const submit = vi.fn();
    const detailsView = render(<LibraryDetails {...detailProps(shared, { submit })} />);
    fireEvent.click(screen.getByRole("button", { name: "指定会话" }));
    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getAllByRole("checkbox") as HTMLInputElement[]).map((box) => box.checked)).toEqual([true, true, true]);
    expect((within(dialog).getByRole("button", { name: "尚未更改" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "画面组 · 视觉伙伴" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "授权所选会话" }));
    expect(submit).toHaveBeenCalledTimes(1);
    const detailsPayload = submit.mock.calls[0]![0] as { readers: LibraryReader[] };
    detailsView.unmount();

    // —— 现场 FieldLibraryLens（同一份 shared=true 夹具）——
    const backend: { snapshot: LibrarySnapshot } = {
      snapshot: snapshotOf([JSON.parse(JSON.stringify(shared))]) as LibrarySnapshot,
    };
    const { calls } = installFetch((url, _init, method, body) => {
      if (url === "/superfish/api/library?projectId=p1" && method === "GET") return okRes(backend.snapshot);
      if (url === "/superfish/api/library" && method === "POST") {
        const mutation = body as { action: string; id: string; projectId: string; version: number; readers: LibraryReader[] };
        if (mutation.action === "grant") {
          const item = backend.snapshot.items.find((entry) => entry.id === mutation.id)!;
          const link = item.links.find((entry) => entry.projectId === mutation.projectId)!;
          link.shared = false;
          link.readers = mutation.readers.map((reader) => ({ ...reader }));
          item.version = mutation.version + 1;
        }
        return okRes({ saved: true, id: mutation.id });
      }
      return undefined;
    });
    const notices: Array<{ tone: string; message: string }> = [];
    render(<LensHarness notices={notices} />);
    const card = await waitFor(() => {
      const el = document.querySelector('[data-item-id="c1"]');
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    fireEvent.click(card);
    const panel = await screen.findByRole("region", { name: "图床发布凭据" });
    expect(panel.textContent).toContain("当前为全员可读：项目内全部成员会话可读取明文");
    expect(panel.textContent).toContain("保存后改为仅指定会话，全员可读随之取消");
    const chip = (name: string): HTMLButtonElement => within(panel).getByRole("button", { name }) as HTMLButtonElement;
    expect([
      chip("统筹间 · 制片阿鲸").getAttribute("aria-pressed"),
      chip("画面组 · 视觉伙伴").getAttribute("aria-pressed"),
      chip("声音组 · 音效伙伴").getAttribute("aria-pressed"),
    ]).toEqual(["true", "true", "true"]);
    const save = within(panel).getByRole("button", { name: "保存授权" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    await Promise.resolve();
    expect(calls.some((call) => call.method === "POST" && call.url === "/superfish/api/library")).toBe(false);

    fireEvent.click(chip("画面组 · 视觉伙伴"));
    await waitFor(() => expect(chip("画面组 · 视觉伙伴").getAttribute("aria-pressed")).toBe("false"));
    const saveReady = within(panel).getByRole("button", { name: "保存授权" }) as HTMLButtonElement;
    expect(saveReady.disabled).toBe(false);
    fireEvent.click(saveReady);
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.url === "/superfish/api/library")).toBe(true));
    const grantCalls = calls.filter((call) => call.method === "POST" && call.url === "/superfish/api/library");
    expect(grantCalls).toHaveLength(1);
    const fieldBody = grantCalls[0]!.body as { action: string; id: string; projectId: string; version: number; readers: LibraryReader[] };
    expect(fieldBody).toEqual({
      action: "grant", projectId: "p1", id: "c1", version: 3,
      readers: [
        { sessionUid: "s-pm", botId: "b-pm", membershipId: "m-pm" },
        { sessionUid: "s-sound", botId: "b-sound", membershipId: "m-sound" },
      ],
    });
    expect(fieldBody.readers).toEqual(detailsPayload.readers);
    await waitFor(() => expect(within(panel).getByText(/已授权给：统筹间 · 制片阿鲸、声音组 · 音效伙伴/)).toBeTruthy());
    expect(panel.textContent).not.toContain("当前为全员可读");
    expect(calls.some((call) => call.url.includes("/library/reveal"))).toBe(false);
  });

  it("FieldLibraryLens：shared=false 初始勾选与已保存 readers 一致，未改动时保存禁用且不发 grant", async () => {
    const item = credentialItem({
      id: "c1", links: [{ projectId: "p1", name: "项目一", shared: false, readers: [readerOf(MEMBERS[1]!)] }],
    });
    const backend: { snapshot: LibrarySnapshot } = {
      snapshot: snapshotOf([JSON.parse(JSON.stringify(item))]) as LibrarySnapshot,
    };
    const { calls } = installFetch((url, _init, method) => {
      if (url === "/superfish/api/library?projectId=p1" && method === "GET") return okRes(backend.snapshot);
      if (url === "/superfish/api/library" && method === "POST") return okRes({ saved: true, id: "c1" });
      return undefined;
    });
    render(<LensHarness notices={[]} />);
    const card = await waitFor(() => {
      const el = document.querySelector('[data-item-id="c1"]');
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    fireEvent.click(card);
    const panel = await screen.findByRole("region", { name: "图床发布凭据" });
    const chip = (name: string): HTMLButtonElement => within(panel).getByRole("button", { name }) as HTMLButtonElement;
    expect([
      chip("统筹间 · 制片阿鲸").getAttribute("aria-pressed"),
      chip("画面组 · 视觉伙伴").getAttribute("aria-pressed"),
      chip("声音组 · 音效伙伴").getAttribute("aria-pressed"),
    ]).toEqual(["false", "true", "false"]);
    const save = within(panel).getByRole("button", { name: "保存授权" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(panel.textContent).toContain("未改动不会保存");
    fireEvent.click(save);
    await Promise.resolve();
    expect(calls.some((call) => call.method === "POST" && call.url === "/superfish/api/library")).toBe(false);

    fireEvent.click(chip("统筹间 · 制片阿鲸"));
    await waitFor(() => expect(chip("统筹间 · 制片阿鲸").getAttribute("aria-pressed")).toBe("true"));
    const ready = within(panel).getByRole("button", { name: "保存授权" }) as HTMLButtonElement;
    expect(ready.disabled).toBe(false);
    fireEvent.click(ready);
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.url === "/superfish/api/library")).toBe(true));
    const body = calls.find((call) => call.method === "POST" && call.url === "/superfish/api/library")!.body;
    expect(body).toEqual({
      action: "grant", projectId: "p1", id: "c1", version: 3,
      readers: [
        { sessionUid: "s-pm", botId: "b-pm", membershipId: "m-pm" },
        { sessionUid: "s-work", botId: "b-work", membershipId: "m-work" },
      ],
    });
  });
});
