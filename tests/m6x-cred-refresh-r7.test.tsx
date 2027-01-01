// @vitest-environment jsdom
/**
 * m6x-cred-refresh-r7 — 授权版本冲突与项目明文边界回归（合成数据、真实组件渲染）：
 *  1. 现场授权草稿绑定 item.version：另一入口把凭据保存到新版本后，旧草稿必须作废并提示重新确认，
 *     不能借最新 version 把旧名单覆盖到新版本；重新确认后的 grant 载荷版本与名单都来自新快照。
 *  2. 授权草稿与基线都绑定完整三元身份（sessionUid + botId + membershipId）：
 *     同 sessionUid 换 membershipId 不继承旧勾选 / 旧基线；成员绑定变化作废旧草稿。
 *  3. 项目侧 LibraryDetails 凭据只给元信息与管理跳转，不挂载 ProtectedValue，不调用 /library/warm
 *     或 /library/reveal；待确认项目凭据同样不暴露明文入口。
 *  4. 全局凭据库（projectId 缺省）保留按需查看：点「查看明文」才请求 reveal，
 *     15 秒自动隐藏并清空 DOM。只使用占位口令字面量，不出现真实凭据/网络。
 */
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LibraryDetails } from "../src/client/pages/projects/LibraryDetails.tsx";
import { FieldLibraryLens } from "../src/client/field/FieldLibraryLens.tsx";
import type { LibraryReader, LibrarySnapshot } from "../src/domain/library.ts";
import type { FieldSpaceActions, SpaceLocalState } from "../src/client/field/types.ts";

configure({ asyncUtilTimeout: 6000 });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.querySelectorAll("[data-sf-portal-root]").forEach((el) => el.remove());
});

const TS = "2026-12-31T00:00:00.000Z";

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
const PM: MemberFixture = { projectId: "p1", name: "统筹间 · 制片阿鲸", sessionUid: "s-pm", botId: "b-pm", membershipId: "m-pm" };
const WORK: MemberFixture = { projectId: "p1", name: "画面组 · 视觉伙伴", sessionUid: "s-work", botId: "b-work", membershipId: "m-work" };
const SOUND: MemberFixture = { projectId: "p1", name: "声音组 · 音效伙伴", sessionUid: "s-sound", botId: "b-sound", membershipId: "m-sound" };
const MEMBERS: readonly MemberFixture[] = [PM, WORK, SOUND];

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

function snapshotOf(items: unknown[], over: Record<string, unknown> = {}): LibrarySnapshot {
  return {
    items, projects: [{ projectId: "p1", name: "项目一" }], members: [...MEMBERS], supported: true, sources: [], ...over,
  } as unknown as LibrarySnapshot;
}

const BASE_LOCAL: SpaceLocalState = {
  sceneTab: "files", selectedOutcomeId: null, selectedVersionByOutcome: {}, noteDrafts: {}, noteModes: {},
  noteTargetsByOutcome: {}, annotationDrafts: {}, goalDraft: null, settingsDraft: null, settingsAnchor: null,
  commissionDraft: null, prefillBotId: null, grantSelectionByItem: {}, libraryEditor: null,
  pendingSelection: null, missingTarget: null, scrollTop: 0,
};

function LensHarness({ notices, onLocal }: {
  notices: Array<{ tone: string; message: string }>;
  onLocal?: (local: SpaceLocalState) => void;
}) {
  const [local, setLocal] = useState<SpaceLocalState>(BASE_LOCAL);
  onLocal?.(local);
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

function detailProps(item: unknown, over: Record<string, unknown> = {}): ComponentProps<typeof LibraryDetails> {
  return {
    item: item as never, projectId: "p1", members: [...MEMBERS] as never,
    projects: [{ projectId: "p1", name: "项目一" }], busy: false, supported: true,
    edit: vi.fn(), notice: vi.fn(), submit: vi.fn(), back: vi.fn(),
    ...over,
  } as ComponentProps<typeof LibraryDetails>;
}

async function openLensPanel(): Promise<HTMLElement> {
  const card = await waitFor(() => {
    const el = document.querySelector('[data-item-id="c1"]');
    expect(el).toBeTruthy();
    return el as HTMLElement;
  });
  fireEvent.click(card);
  return await screen.findByRole("region", { name: "图床发布凭据" });
}

function chipOf(panel: HTMLElement, name: string): HTMLButtonElement {
  return within(panel).getByRole("button", { name }) as HTMLButtonElement;
}

// ── 1. 授权草稿版本冲突 ─────────────────────────────────────────────────────

describe("FieldLibraryLens 授权草稿：版本变化即作废并提示重新确认", () => {
  it("v3 旧草稿遇到另一入口保存出的 v4 新名单：不得借 v4 覆盖；重新确认后才按 v4 + 新名单提交", async () => {
    const restricted = credentialItem({
      id: "c1", version: 3,
      links: [{ projectId: "p1", name: "项目一", shared: false, readers: [readerOf(WORK)] }],
    });
    const backend: { snapshot: LibrarySnapshot } = { snapshot: snapshotOf([restricted]) };
    const posts: Array<Record<string, unknown>> = [];
    installFetch((url, _init, method, body) => {
      if (url === "/superfish/api/library?projectId=p1" && method === "GET") return okRes(backend.snapshot);
      if (url === "/superfish/api/library" && method === "POST") {
        const mutation = body as { action: string; id: string; projectId: string; version: number; readers: LibraryReader[] };
        posts.push(mutation as unknown as Record<string, unknown>);
        if (mutation.action === "grant") {
          const item = backend.snapshot.items.find((entry) => entry.id === mutation.id)!;
          if (mutation.version !== item.version) return failRes("LIBRARY_STALE", "资料已更新，请刷新后重试。", 409);
          const link = item.links.find((entry) => entry.projectId === mutation.projectId)!;
          link.shared = false;
          link.readers = mutation.readers.map((reader) => ({ ...reader }));
          item.version += 1;
        }
        return okRes({ saved: true, id: mutation.id });
      }
      return undefined;
    });

    const notices: Array<{ tone: string; message: string }> = [];
    let latestLocal: SpaceLocalState = BASE_LOCAL;
    render(<LensHarness notices={notices} onLocal={(local) => { latestLocal = local; }} />);
    const panel = await openLensPanel();
    expect([
      chipOf(panel, PM.name).getAttribute("aria-pressed"),
      chipOf(panel, WORK.name).getAttribute("aria-pressed"),
      chipOf(panel, SOUND.name).getAttribute("aria-pressed"),
    ]).toEqual(["false", "true", "false"]);
    expect((within(panel).getByRole("button", { name: "保存授权" }) as HTMLButtonElement).disabled).toBe(true);

    // 现场在 v3 上勾选统筹间（草稿 = 统筹间 + 画面组，尚未保存）。
    fireEvent.click(chipOf(panel, PM.name));
    await waitFor(() => expect(chipOf(panel, PM.name).getAttribute("aria-pressed")).toBe("true"));
    expect((within(panel).getByRole("button", { name: "保存授权" }) as HTMLButtonElement).disabled).toBe(false);
    expect(Object.keys(latestLocal.grantSelectionByItem)).toEqual(["c1"]);

    // 另一入口（全局/右栏）已用 v3 保存出新名单：仅声音组，服务端版本升到 v4。
    const item = backend.snapshot.items[0]!;
    item.version = 4;
    item.links[0]!.readers = [readerOf(SOUND)];
    item.links[0]!.shared = false;

    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(screen.getByTestId("field-credential-grant-stale").textContent).toContain("已更新到 v4"));
    const stale = screen.getByTestId("field-credential-grant-stale");
    expect(stale.textContent).toContain("作废");
    expect(stale.textContent).toContain("重新确认");
    expect(notices.some((notice) => notice.tone === "error"
      && notice.message.includes("作废") && notice.message.includes("重新确认"))).toBe(true);

    // 旧草稿已从 lifted 状态移除；显示的是 v4 的真实基线（仅声音组），未改动不可保存。
    await waitFor(() => expect(latestLocal.grantSelectionByItem.c1).toBeUndefined());
    expect([
      chipOf(panel, PM.name).getAttribute("aria-pressed"),
      chipOf(panel, WORK.name).getAttribute("aria-pressed"),
      chipOf(panel, SOUND.name).getAttribute("aria-pressed"),
    ]).toEqual(["false", "false", "true"]);
    const disabledSave = within(panel).getByRole("button", { name: "保存授权" }) as HTMLButtonElement;
    expect(disabledSave.disabled).toBe(true);
    fireEvent.click(disabledSave);
    await Promise.resolve();
    expect(posts.filter((post) => post.action === "grant")).toHaveLength(0);

    // 重新确认：显式勾选统筹间后 stale 提示消失，保存载荷必须绑定 v4 且不再包含旧草稿里的画面组。
    fireEvent.click(chipOf(panel, PM.name));
    await waitFor(() => expect(chipOf(panel, PM.name).getAttribute("aria-pressed")).toBe("true"));
    expect(within(panel).queryByTestId("field-credential-grant-stale")).toBeNull();
    const readySave = within(panel).getByRole("button", { name: "保存授权" }) as HTMLButtonElement;
    expect(readySave.disabled).toBe(false);
    fireEvent.click(readySave);
    await waitFor(() => expect(posts.filter((post) => post.action === "grant")).toHaveLength(1));
    expect(posts[0]).toEqual({
      action: "grant", projectId: "p1", id: "c1", version: 4,
      readers: [readerOf(PM), readerOf(SOUND)],
    });
    await waitFor(() => expect(within(panel).getByText(/已授权给：统筹间 · 制片阿鲸、声音组 · 音效伙伴/)).toBeTruthy());
    expect(backend.snapshot.items[0]!.version).toBe(5);
    expect(latestLocal.grantSelectionByItem.c1).toBeUndefined();
  });

  it("本地快照仍旧但服务端已是 v4：保存收到 LIBRARY_STALE 后自动刷新、作废旧草稿并提示重新确认", async () => {
    const restricted = credentialItem({
      id: "c1", version: 3,
      links: [{ projectId: "p1", name: "项目一", shared: false, readers: [readerOf(WORK)] }],
    });
    const backend: { snapshot: LibrarySnapshot } = { snapshot: snapshotOf([restricted]) };
    const posts: Array<Record<string, unknown>> = [];
    installFetch((url, _init, method, body) => {
      if (url === "/superfish/api/library?projectId=p1" && method === "GET") return okRes(backend.snapshot);
      if (url === "/superfish/api/library" && method === "POST") {
        const mutation = body as { action: string; version: number };
        posts.push(mutation as unknown as Record<string, unknown>);
        if (mutation.action === "grant") {
          // 另一入口已在服务端保存：只留声音组并升到 v4；本地尚未刷新（仍显示 v3 旧名单）。
          const item = backend.snapshot.items[0]!;
          item.version = 4;
          item.links[0]!.readers = [readerOf(SOUND)];
          item.links[0]!.shared = false;
          return failRes("LIBRARY_STALE", "资料已更新，请刷新后重试。", 409);
        }
        return okRes({ saved: true, id: "c1" });
      }
      return undefined;
    });

    const notices: Array<{ tone: string; message: string }> = [];
    let latestLocal: SpaceLocalState = BASE_LOCAL;
    render(<LensHarness notices={notices} onLocal={(local) => { latestLocal = local; }} />);
    const panel = await openLensPanel();
    fireEvent.click(chipOf(panel, PM.name));
    await waitFor(() => expect(chipOf(panel, PM.name).getAttribute("aria-pressed")).toBe("true"));
    expect((within(panel).getByRole("button", { name: "保存授权" }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(within(panel).getByRole("button", { name: "保存授权" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    // 旧草稿只按自己绑定的 v3 提交一次；服务端拒绝后自动拉新快照。
    expect(posts[0]).toMatchObject({ action: "grant", version: 3 });
    await waitFor(() => expect(screen.getByTestId("field-credential-grant-stale").textContent).toContain("已更新到 v4"));
    expect(screen.getByTestId("field-credential-grant-stale").textContent).toContain("作废");
    expect(notices.some((notice) => notice.tone === "error" && notice.message.includes("重新确认"))).toBe(true);
    await waitFor(() => expect(latestLocal.grantSelectionByItem.c1).toBeUndefined());
    expect([
      chipOf(panel, PM.name).getAttribute("aria-pressed"),
      chipOf(panel, WORK.name).getAttribute("aria-pressed"),
      chipOf(panel, SOUND.name).getAttribute("aria-pressed"),
    ]).toEqual(["false", "false", "true"]);
    const save = within(panel).getByRole("button", { name: "保存授权" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    await Promise.resolve();
    expect(posts).toHaveLength(1);
  });
});

// ── 2. 同 uid 不同 membership ────────────────────────────────────────────────

describe("三元身份：同 sessionUid 不同 membershipId 不继承旧基线/旧草稿", () => {
  it("旧 readers 的 same-uid 旧 membership 不算新席位基线；草稿选中成员被替换后作废并提示，重新确认用新 membership 提交", async () => {
    const staleReader: LibraryReader = { sessionUid: "s-pm", botId: "b-pm", membershipId: "m-pm-old" };
    const item = credentialItem({
      id: "c1", version: 3,
      links: [{ projectId: "p1", name: "项目一", shared: false, readers: [staleReader] }],
    });
    const backend: { snapshot: LibrarySnapshot } = { snapshot: snapshotOf([item]) };
    const posts: Array<Record<string, unknown>> = [];
    installFetch((url, _init, method, body) => {
      if (url === "/superfish/api/library?projectId=p1" && method === "GET") return okRes(backend.snapshot);
      if (url === "/superfish/api/library" && method === "POST") {
        const mutation = body as Record<string, unknown>;
        posts.push(mutation);
        return okRes({ saved: true, id: "c1" });
      }
      return undefined;
    });

    const notices: Array<{ tone: string; message: string }> = [];
    let latestLocal: SpaceLocalState = BASE_LOCAL;
    render(<LensHarness notices={notices} onLocal={(local) => { latestLocal = local; }} />);
    const panel = await openLensPanel();

    // 已保存 readers 只有同 uid 的旧 membership：当前新席位（m-pm）不能被当成已授权基线。
    expect([
      chipOf(panel, PM.name).getAttribute("aria-pressed"),
      chipOf(panel, WORK.name).getAttribute("aria-pressed"),
      chipOf(panel, SOUND.name).getAttribute("aria-pressed"),
    ]).toEqual(["false", "false", "false"]);
    expect((within(panel).getByRole("button", { name: "保存授权" }) as HTMLButtonElement).disabled).toBe(true);

    // 显式勾选当前席位 m-pm，形成绑定三元身份的 v3 草稿。
    fireEvent.click(chipOf(panel, PM.name));
    await waitFor(() => expect(chipOf(panel, PM.name).getAttribute("aria-pressed")).toBe("true"));
    expect(Object.keys(latestLocal.grantSelectionByItem)).toEqual(["c1"]);

    // 平台同步：同一 sessionUid s-pm 换了新席位 m-pm-v2，凭据自身版本不变（仍 v3）。
    const replacement: MemberFixture = { ...PM, name: "统筹间 · 制片阿鲸（新席位）", membershipId: "m-pm-v2" };
    backend.snapshot = snapshotOf(
      [JSON.parse(JSON.stringify(item))],
      { members: [replacement, WORK, SOUND] },
    );

    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(screen.getByTestId("field-credential-grant-stale").textContent).toContain("成员或会话绑定已变化"));
    expect(screen.getByTestId("field-credential-grant-stale").textContent).toContain("重新确认");
    expect(notices.some((notice) => notice.tone === "error" && notice.message.includes("作废"))).toBe(true);
    await waitFor(() => expect(latestLocal.grantSelectionByItem.c1).toBeUndefined());
    // 新席位（虽然同 uid）不得继承旧草稿勾选，保存仍禁用。
    expect(chipOf(panel, replacement.name).getAttribute("aria-pressed")).toBe("false");
    expect((within(panel).getByRole("button", { name: "保存授权" }) as HTMLButtonElement).disabled).toBe(true);
    expect(posts).toHaveLength(0);

    // 用户重新确认新席位后，载荷里的 membershipId 必须是新值。
    fireEvent.click(chipOf(panel, replacement.name));
    await waitFor(() => expect(chipOf(panel, replacement.name).getAttribute("aria-pressed")).toBe("true"));
    const save = within(panel).getByRole("button", { name: "保存授权" }) as HTMLButtonElement;
    fireEvent.click(save);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      action: "grant", projectId: "p1", id: "c1", version: 3,
      readers: [{ sessionUid: "s-pm", botId: "b-pm", membershipId: "m-pm-v2" }],
    });
  });
});

// ── 3. 项目侧无明文路径 ──────────────────────────────────────────────────────

describe("项目侧 LibraryDetails：只显示凭据元信息与管理跳转", () => {
  it("活跃项目凭据不挂载 ProtectedValue/不调用 warm 或 reveal；管理凭据仍回调入口", async () => {
    const secret = "占位演示口令-R7-项目侧不应出现";
    const { calls } = installFetch((url) => {
      if (url.includes("/library/warm")) return okRes({ warmed: true });
      if (url.includes("/library/reveal")) return okRes({ secret });
      return undefined;
    });
    const onCredential = vi.fn();
    const item = credentialItem({ id: "c1", version: 3, state: "active", secret });
    const view = render(<LibraryDetails {...detailProps(item, { projectId: "p1", onCredential, supported: true })} />);

    expect(screen.getByRole("heading", { name: "图床发布凭据" })).toBeTruthy();
    const text = view.container.textContent || "";
    expect(text).toContain("svc_account");
    expect(text).toContain("vault://credentials/c1");
    expect(view.container.querySelector(".sfl-protected")).toBeNull();
    expect(screen.queryByRole("button", { name: "查看明文" })).toBeNull();
    expect(screen.queryByRole("button", { name: "复制明文" })).toBeNull();
    expect(screen.queryByText(/15 秒后或离开时自动隐藏/)).toBeNull();
    expect(text).not.toContain(secret);

    const manage = screen.getByRole("button", { name: "管理凭据" }) as HTMLButtonElement;
    expect(manage.disabled).toBe(false);
    fireEvent.click(manage);
    expect(onCredential).toHaveBeenCalledTimes(1);
    expect(onCredential).toHaveBeenCalledWith("c1");
    // 给潜在异步 warm/reveal 落地时间，仍必须零调用、零明文。
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(calls.some((call) => call.url.includes("/library/warm"))).toBe(false);
    expect(calls.some((call) => call.url.includes("/library/reveal"))).toBe(false);
    expect(document.body.textContent || "").not.toContain(secret);
  });

  it("待确认的项目凭据同样不挂载明文路径；确认收录/忽略等原有动作仍在", async () => {
    const secret = "占位演示口令-R7-待确认不应出现";
    const { calls } = installFetch((url) => {
      if (url.includes("/library/warm")) return okRes({ warmed: true });
      if (url.includes("/library/reveal")) return okRes({ secret });
      return undefined;
    });
    const item = credentialItem({ id: "c1", version: 3, state: "pending", secret, links: [] });
    const view = render(<LibraryDetails {...detailProps(item, { projectId: "p1", supported: true })} />);
    expect(view.container.querySelector(".sfl-protected")).toBeNull();
    expect(screen.queryByRole("button", { name: "查看明文" })).toBeNull();
    expect(screen.getByRole("button", { name: "确认收录" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "忽略" })).toBeTruthy();
    expect(view.container.textContent || "").not.toContain(secret);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(calls.some((call) => call.url.includes("/library/warm"))).toBe(false);
    expect(calls.some((call) => call.url.includes("/library/reveal"))).toBe(false);
  });
});

// ── 4. 全局凭据库保留按需查看与计时 ─────────────────────────────────────────

describe("全局凭据库（projectId 缺省）：保留 ProtectedValue 按需查看与 15 秒计时", () => {
  it("打开不自动 reveal；点击查看明文才请求 reveal，15 秒定时器到点清空 DOM 并回到隐藏", async () => {
    const secret = "占位演示口令-R7-全局按需显示";
    const { calls } = installFetch((url, _init, method) => {
      if (url.includes("/library/warm") && method === "POST") return okRes({ warmed: true });
      if (url.includes("/library/reveal") && method === "POST") return okRes({ secret });
      return undefined;
    });
    const scheduled: Array<{ readonly fn: () => void; readonly ms: number }> = [];
    const realSetTimeout = window.setTimeout.bind(window);
    const timerSpy = vi.spyOn(window, "setTimeout").mockImplementation(((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms === 15000 && typeof fn === "function") {
        scheduled.push({ fn: fn as () => void, ms });
        return 424242 as unknown as number;
      }
      return realSetTimeout(fn as never, ms, ...args) as unknown as number;
    }) as unknown as typeof window.setTimeout);
    try {
      const item = credentialItem({ id: "c1", version: 3, state: "active", secret });
      render(<LibraryDetails {...detailProps(item, { projectId: undefined })} />);
      await waitFor(() => expect(calls.some((call) => call.url.includes("/library/warm"))).toBe(true));
      expect(calls.some((call) => call.url.includes("/library/reveal"))).toBe(false);
      expect(document.querySelector(".sfl-protected code")?.textContent).toBe("");
      expect(document.body.textContent || "").not.toContain(secret);

      fireEvent.click(screen.getByRole("button", { name: "查看明文" }));
      await waitFor(() => expect(document.querySelector(".sfl-protected code")?.textContent).toBe(secret));
      const revealCall = calls.find((call) => call.url.includes("/library/reveal"));
      expect(revealCall?.method).toBe("POST");
      expect(revealCall?.body).toEqual({ id: "c1", version: 3 });
      expect(screen.getByRole("button", { name: "隐藏" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "复制明文" })).toBeTruthy();

      await waitFor(() => expect(scheduled.length).toBeGreaterThanOrEqual(1));
      expect(scheduled[0]!.ms).toBe(15000);
      act(() => { scheduled[0]!.fn(); });
      expect(document.querySelector(".sfl-protected code")?.textContent).toBe("");
      expect(screen.getByRole("button", { name: "查看明文" })).toBeTruthy();
      expect(document.body.textContent || "").not.toContain(secret);
    } finally {
      timerSpy.mockRestore();
    }
  });
});
