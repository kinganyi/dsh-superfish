// @vitest-environment jsdom
/**
 * m6x partner (IN-2026-12-31-010 #6):
 *  - two genuine visible sections:「全部伙伴」and「全部职能」— no hidden tabs or mirrors;
 *  - partner detail is a real SfDialog that owns mounting / unmounting (owner-only HTTP);
 *  - the functions directory lists the whole GET /functions catalogue (all six backend
 *    statuses, unmounted functions included) and never mounts anything itself;
 *  - compact workshop rows, fixed dock + floating publish gate, no auto-scroll;
 *  - keyboard Escape focus return, nested dialog layering, dirty long-term guard,
 *    role-portrait radio focus + avatar fallback, and old deep links that still have users.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LivePartnersPage } from "../src/client/components/partners/index.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { readAvatar, saveAvatar } from "../src/client/pages/bots/avatar.ts";
import {
  createBaseState,
  createMockServer,
  makeDetail,
  makeRevision,
  makeStep,
  type MockState,
} from "./soul-s4-fixtures.ts";

class MemStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, String(value));
  }
}

vi.stubGlobal("localStorage", new MemStorage());

const noop = (): void => undefined;
const text = (el: Element | null): string => (el ? el.textContent || "" : "");

function envelopeOk(data: unknown, status = 200): Response {
  const payload = { ok: true, data, error: null, meta: { ts: new Date().toISOString(), durationMs: 1 } };
  return {
    ok: true,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  } as unknown as Response;
}

function envelopeFail(status: number, code: string, message: string): Response {
  const payload = { ok: false, data: null, error: { code, message }, meta: { ts: new Date().toISOString(), durationMs: 1 } };
  return {
    ok: false,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  } as unknown as Response;
}

interface MountPatch {
  readonly setFail: (fail: { readonly code: string; readonly message: string } | null) => void;
}

/** Wrap the shared fetch mock with the real owner-only mount / unmount routes. */
function installMountPatch(server: ReturnType<typeof createMockServer>, state: MockState): MountPatch {
  const original = server.fetchMock.getMockImplementation()!;
  let fail: { readonly code: string; readonly message: string } | null = null;
  server.fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url ?? String(input);
    const url = new URL(raw, "http://localhost");
    let route = url.pathname;
    if (route.startsWith("/superfish/api")) route = route.slice("/superfish/api".length);
    const method = (init?.method ?? "GET").toUpperCase();
    const match = /^\/bots\/([^/]+)\/functions\/([^/]+)\/mount$/.exec(route);
    if (match && (method === "POST" || method === "DELETE")) {
      const botId = decodeURIComponent(match[1]!);
      const functionId = decodeURIComponent(match[2]!);
      let body: Record<string, unknown> = {};
      if (typeof init?.body === "string" && init.body.trim()) {
        try {
          body = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          body = {};
        }
      }
      state.calls.push({ method, path: route, search: "", body });
      const bot = state.bots.find((item) => item.botId === botId);
      const detail = state.details[functionId];
      if (!bot || !detail) return envelopeFail(400, "MOUNT_FAILED", "BOT or Function not found");
      if (method === "POST") {
        if (fail) return envelopeFail(400, fail.code, fail.message);
        if (detail.status !== "published") return envelopeFail(400, "FUNCTION_NOT_PUBLISHED", "Function must be published");
        const current = detail.mountedBots ?? [];
        if (!current.some((item) => item.botId === botId)) {
          detail.mountedBots = [...current, { botId, name: bot.name, isFlagship: bot.isFlagship === true }];
          bot.mountedFunctions = [
            ...(bot.mountedFunctions ?? []),
            { functionId: detail.functionId, slug: detail.slug, name: detail.name, summary: detail.summary, status: detail.status, revision: detail.revision },
          ];
        }
        return envelopeOk({ botId, functionId });
      }
      const current = detail.mountedBots ?? [];
      if (!current.some((item) => item.botId === botId)) {
        return envelopeFail(400, "UNMOUNT_FAILED", "Active mount not found");
      }
      detail.mountedBots = current.filter((item) => item.botId !== botId);
      bot.mountedFunctions = (bot.mountedFunctions ?? []).filter((item) => (item.functionId ?? item.slug) !== functionId);
      return envelopeOk({ botId, functionId, signalId: null });
    }
    return original(input as never, init as never) as Promise<Response>;
  });
  server.install();
  return { setFail: (next) => { fail = next; } };
}

/** Add real unmounted functions in five more backend states (published/draft/blocked/deprecated/retired). */
function addUnmountedFunctions(state: MockState): void {
  const publishedRev = makeRevision({
    revisionId: "rev-unm-pub-2",
    functionId: "fn-unm-pub",
    revision: 2,
    status: "published",
    body: "未挂载已发布职能正文",
    steps: [makeStep({ stepId: "unm_pub_s1", ordinal: 1, title: "核对发布门槛", instruction: "核对真实发布门槛", acceptance: "门槛全部有据" })],
    predictionJson: { summary: "发布后可用", criteriaSummary: "只挂载已发布职能" },
    contextJson: { covers: ["发布检查"], doesNotCover: ["跳过发布"] },
    publishedAt: "2026-12-20T10:00:00Z",
  });
  state.details["fn-unm-pub"] = makeDetail({
    functionId: "fn-unm-pub",
    slug: "unmounted-published",
    name: "未挂载已发布职能",
    summary: "用于验证未挂载职能的查看、修订与挂载",
    status: "published",
    currentRevisionId: "rev-unm-pub-2",
    body: publishedRev.body ?? "",
    steps: publishedRev.steps ?? [],
    revisions: [publishedRev],
    mountedBots: [],
  });
  const draftRev = makeRevision({
    revisionId: "rev-unm-draft-1",
    functionId: "fn-unm-draft",
    revision: 1,
    status: "draft",
    body: "未挂载草稿正文",
    steps: [makeStep({ stepId: "unm_draft_s1", ordinal: 1, title: "起草中的步骤" })],
    predictionJson: { summary: "草稿预期", criteriaSummary: "草稿标准" },
  });
  state.details["fn-unm-draft"] = makeDetail({
    functionId: "fn-unm-draft",
    slug: "unmounted-draft",
    name: "未挂载草稿职能",
    summary: "尚未发布，不能直接挂载",
    status: "draft",
    currentRevisionId: "rev-unm-draft-1",
    body: draftRev.body ?? "",
    steps: draftRev.steps ?? [],
    revisions: [draftRev],
    mountedBots: [],
  });
  for (const status of ["blocked", "deprecated", "retired"] as const) {
    const rev = makeRevision({
      revisionId: `rev-unm-${status}-1`,
      functionId: `fn-unm-${status}`,
      revision: 1,
      status: "draft",
      body: `${status} 正文`,
      steps: [makeStep({ stepId: `unm_${status}_s1`, ordinal: 1, title: `${status} 步骤` })],
    });
    state.details[`fn-unm-${status}`] = makeDetail({
      functionId: `fn-unm-${status}`,
      slug: `unmounted-${status}`,
      name: `未挂载${status}职能`,
      summary: `真实后端状态 ${status}`,
      status,
      currentRevisionId: rev.revisionId,
      body: rev.body ?? "",
      steps: rev.steps ?? [],
      revisions: [rev],
      mountedBots: [],
    });
  }
}

async function openDesignerDetail(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByTestId("partner-open-designer"));
  return screen.findByTestId("partner-detail-dialog");
}

async function openDesignerWorkshop(): Promise<void> {
  fireEvent.click(await screen.findByTestId("partner-rev-designer"));
  await screen.findByTestId("revision-workshop");
}

beforeEach(() => {
  localStorage.clear();
  clearSuperfishCache();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.stubGlobal("localStorage", new MemStorage());
});

describe("m6x partner — partner detail dialog, full functions catalogue and compact workshop", () => {
  it("01. 只有两个真实页签；伙伴详情是真实 SfDialog 浮窗，画廊留在背后，无隐藏兼容按钮", async () => {
    const server = createMockServer();
    installMountPatch(server, server.state);
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await screen.findByTestId("partner-card-wrap-designer");

    const tabs = [...document.querySelectorAll(".sfp-lens-tab")].map((el) => text(el).trim());
    expect(tabs).toEqual(["全部伙伴", "全部职能"]);
    expect(screen.getByTestId("lens-all").getAttribute("data-active")).toBe("true");
    expect(screen.getByTestId("lens-functions")).toBeTruthy();
    expect(screen.queryByTestId("lens-detail")).toBeNull();
    expect(screen.queryByTestId("lens-revision")).toBeNull();
    expect(screen.getByTestId("partners-studio").getAttribute("data-sfp-lens")).toBe("all");
    expect(screen.getByTestId("partners-studio").getAttribute("data-sfp-detail-open")).toBe("false");

    fireEvent.click(screen.getByTestId("partner-open-designer"));
    const dialog = await screen.findByTestId("partner-detail-dialog");
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(within(dialog).getByTestId("lens-detail-view")).toBeTruthy();
    expect(within(dialog).queryByTestId("detail-back")).toBeNull();
    expect(within(dialog).getByTestId("partner-detail-bg-open-bot_designer")).toBeTruthy();
    expect(screen.getByTestId("lens-all-view")).toBeTruthy();
    expect(screen.getByTestId("partners-studio").getAttribute("data-sfp-lens")).toBe("all");
    expect(screen.getByTestId("partners-studio").getAttribute("data-sfp-detail-open")).toBe("true");
    // No standalone detail page: the only lens-lookalike elements are the two real tabs.
    expect([...document.querySelectorAll(".sfp-lens-tab")].map((el) => text(el).trim())).toEqual(["全部伙伴", "全部职能"]);
    expect(text(within(dialog).getByTestId("lens-detail-view"))).toContain("体验设计师");
  });

  it("02. 全部职能：GET /functions 全集（含未挂载与六种状态），搜索/筛选/直接处理未挂载职能，页面内不挂载", async () => {
    const server = createMockServer();
    installMountPatch(server, server.state);
    addUnmountedFunctions(server.state);
    const total = Object.keys(server.state.details).length;
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await screen.findByTestId("partner-card-wrap-designer");
    fireEvent.click(screen.getByTestId("lens-functions"));
    const dir = await screen.findByTestId("lens-functions-view");
    expect(text(screen.getByTestId("partners-count"))).toContain(`${total} 项职能`);
    for (const id of ["fn-unm-pub", "fn-unm-draft", "fn-unm-blocked", "fn-unm-deprecated", "fn-unm-retired", "fn-design"]) {
      expect(screen.getByTestId(`function-row-${id}`)).toBeTruthy();
    }
    expect(screen.getByTestId("function-row-fn-unm-pub").textContent).toContain("未挂载");
    expect(screen.getByTestId("function-row-fn-unm-blocked").getAttribute("data-status")).toBe("blocked");
    expect(screen.getByTestId("function-row-fn-unm-blocked").textContent).toContain("已阻塞");
    expect(screen.getByTestId("function-row-fn-unm-retired").getAttribute("data-status")).toBe("retired");
    expect(screen.getByTestId("function-row-fn-unm-retired").textContent).toContain("已退役");

    // Search narrows by name/summary and keeps the selection independent of a partner.
    fireEvent.change(screen.getByTestId("fn-search-input"), { target: { value: "未挂载已发布" } });
    expect(screen.getByTestId("function-row-fn-unm-pub")).toBeTruthy();
    expect(screen.queryByTestId("function-row-fn-design")).toBeNull();
    fireEvent.change(screen.getByTestId("fn-search-input"), { target: { value: "" } });

    fireEvent.click(screen.getByTestId("dir-mount-unmounted"));
    expect(screen.getByTestId("function-row-fn-unm-pub")).toBeTruthy();
    expect(screen.queryByTestId("function-row-fn-design")).toBeNull();
    fireEvent.click(screen.getByTestId("dir-mount-all"));

    fireEvent.click(screen.getByTestId("dir-status-blocked"));
    expect(screen.getByTestId("function-row-fn-unm-blocked")).toBeTruthy();
    expect(screen.queryByTestId("function-row-fn-unm-pub")).toBeNull();
    fireEvent.click(screen.getByTestId("dir-status-all"));

    // Select the unmounted published function: detail loads lazily from GET /functions/:id.
    fireEvent.click(screen.getByTestId("function-row-fn-unm-pub"));
    const workshop = await screen.findByTestId("revision-workshop");
    expect(workshop.textContent).toContain("未挂载已发布职能");
    expect(text(document.querySelector(".sfp-crumb-current"))).toBe("未挂载已发布职能");
    await waitFor(() => expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("核对发布门槛"));
    expect(text(screen.getByTestId("function-detail-status"))).toBe("已发布");
    expect(screen.getByTestId("fn-manage-mount-btn").textContent).toContain("去伙伴详情管理挂载");

    // The functions directory itself never offers mount/unmount.
    expect(dir.querySelectorAll('[data-sf-cap="fn.mount"]').length).toBe(0);
    expect(within(dir).queryByTestId(/^mount-btn-/)).toBeNull();
    expect(within(dir).queryByTestId(/^fn-unmount-/)).toBeNull();

    // Real write receipt: editing an unmounted function creates a draft revision via POST.
    fireEvent.change(screen.getByTestId("step-name-input"), { target: { value: "未挂载职能改写的步骤" } });
    expect(workshop.getAttribute("data-dirty")).toBe("true");
    fireEvent.click(screen.getByTestId("save-draft-btn"));
    await waitFor(() => expect(text(screen.getByTestId("workshop-feedback"))).toContain("草稿已保存"));
    const created = server.state.calls.filter((call) => call.method === "POST" && call.path === "/functions/fn-unm-pub/revisions");
    expect(created).toHaveLength(1);
    const steps = (created[0]!.body as { steps: Array<{ title: string }> }).steps;
    expect(steps[0]!.title).toBe("未挂载职能改写的步骤");
    // Still published online; only the draft changed.
    expect(server.state.details["fn-unm-pub"]!.status).toBe("published");
  });

  it("03. 伙伴详情负责挂载/卸载：确认后真实 POST/DELETE；未发布禁用；失败原样回显不假成功", async () => {
    const server = createMockServer();
    const patch = installMountPatch(server, server.state);
    addUnmountedFunctions(server.state);
    render(<LivePartnersPage onOpenSheHome={noop} />);
    const dialog = await openDesignerDetail();
    expect(within(dialog).getByTestId("fn-card-fn-design")).toBeTruthy();

    fireEvent.click(within(dialog).getByTestId("mount-open-btn"));
    const picker = await within(dialog).findByTestId("mount-picker");
    expect(within(picker).getByTestId("mount-candidate-fn-unm-pub")).toBeTruthy();
    // Draft / blocked / deprecated / retired cannot be mounted from the UI.
    for (const id of ["fn-unm-draft", "fn-unm-blocked", "fn-unm-deprecated", "fn-unm-retired"]) {
      expect((within(picker).getByTestId(`mount-btn-${id}`) as HTMLButtonElement).disabled).toBe(true);
      expect(text(within(picker).getByTestId(`mount-hint-${id}`))).toContain("正式发布后才能挂载");
    }

    // Server rejection: keeps the confirm dialog open with the backend's real message.
    patch.setFail({ code: "FUNCTION_NOT_PUBLISHED", message: "Function must be published before mounting" });
    fireEvent.click(within(picker).getByTestId("mount-btn-fn-unm-pub"));
    const confirm = await screen.findByTestId("mount-confirm-dialog");
    expect(text(confirm)).toContain("为「体验设计师」挂载「未挂载已发布职能」？");
    fireEvent.click(screen.getByTestId("mount-confirm-submit"));
    const error = await screen.findByTestId("mount-error");
    expect(error.getAttribute("role")).toBe("alert");
    expect(text(error)).toContain("Function must be published before mounting");
    expect(text(error)).toContain("该职能尚未正式发布");
    expect(screen.getByTestId("mount-confirm-dialog")).toBeTruthy();
    expect(screen.queryByTestId("mount-notice")).toBeNull();
    expect(server.state.details["fn-unm-pub"]!.mountedBots ?? []).toHaveLength(0);

    // Retry after the server accepts: only then is success reported and the UI refreshed.
    patch.setFail(null);
    fireEvent.click(screen.getByTestId("mount-confirm-submit"));
    await waitFor(() => expect(screen.queryByTestId("mount-confirm-dialog")).toBeNull());
    await waitFor(() => expect(text(screen.getByTestId("mount-notice"))).toContain("已为「体验设计师」挂载「未挂载已发布职能」"));
    const mounts = server.state.calls.filter((call) => call.method === "POST" && call.path === "/bots/bot_designer/functions/fn-unm-pub/mount");
    expect(mounts).toHaveLength(2);
    expect(server.state.details["fn-unm-pub"]!.mountedBots?.some((bot) => bot.botId === "bot_designer")).toBe(true);
    expect(server.state.bots.find((bot) => bot.botId === "bot_designer")!.mountedFunctions?.some((fn) => fn.functionId === "fn-unm-pub")).toBe(true);
    // The mounted card + banner pill now show the freshly mounted function; candidate is gone.
    await waitFor(() => expect(within(dialog).getByTestId("fn-card-fn-unm-pub")).toBeTruthy());
    expect(within(dialog).getByTestId("banner-function-fn-unm-pub")).toBeTruthy();
    expect(within(dialog).queryByTestId("mount-candidate-fn-unm-pub")).toBeNull();

    // Unmount goes through its own confirmation and the real DELETE route.
    fireEvent.click(within(dialog).getByTestId("fn-unmount-fn-unm-pub"));
    const unmount = await screen.findByTestId("mount-confirm-dialog");
    expect(text(unmount)).toContain("从「体验设计师」卸载「未挂载已发布职能」？");
    fireEvent.click(screen.getByTestId("mount-confirm-submit"));
    await waitFor(() => expect(screen.queryByTestId("mount-confirm-dialog")).toBeNull());
    await waitFor(() => expect(text(screen.getByTestId("mount-notice"))).toContain("已从「体验设计师」卸载「未挂载已发布职能」"));
    const unmounts = server.state.calls.filter((call) => call.method === "DELETE" && call.path === "/bots/bot_designer/functions/fn-unm-pub/mount");
    expect(unmounts).toHaveLength(1);
    expect(server.state.details["fn-unm-pub"]!.mountedBots ?? []).toHaveLength(0);
    await waitFor(() => expect(within(dialog).queryByTestId("fn-card-fn-unm-pub")).toBeNull());
    // Reopened picker shows it as a candidate again.
    fireEvent.click(within(dialog).getByTestId("mount-open-btn"));
    fireEvent.click(within(dialog).getByTestId("mount-open-btn"));
    await waitFor(() => expect(within(dialog).getByTestId("mount-candidate-fn-unm-pub")).toBeTruthy());
  });

  it("04. 键盘焦点：嵌套确认 Escape 只关最上层并回焦；伙伴浮窗 Escape 关闭回焦触发卡片；头像单选键盘与回退", async () => {
    const server = createMockServer();
    installMountPatch(server, server.state);
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await screen.findByTestId("partner-card-wrap-designer");

    // Invalid/legacy local avatar value falls back to the role-default portrait.
    localStorage.setItem("dsh-superfish:avatar:v1:bot_designer", "999");
    expect(readAvatar("bot_designer")).toBeNull();
    expect(screen.getByTestId("partner-avatar-designer").getAttribute("data-avatar-source")).toBe("role-default");

    const trigger = screen.getByTestId("partner-open-designer") as HTMLButtonElement;
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = await screen.findByTestId("partner-detail-dialog");
    await waitFor(() => expect(document.activeElement && dialog.contains(document.activeElement)).toBe(true));

    // Nested confirmation: Escape closes only the confirm layer and returns focus to its trigger.
    const unmountTrigger = within(dialog).getByTestId("fn-unmount-fn-design") as HTMLButtonElement;
    unmountTrigger.focus();
    fireEvent.click(unmountTrigger);
    await screen.findByTestId("mount-confirm-dialog");
    await waitFor(() => expect(document.querySelector('[data-testid="mount-confirm-dialog"]')!.contains(document.activeElement as Node) || document.activeElement === document.body).toBe(true));
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("mount-confirm-dialog")).toBeNull());
    expect(screen.getByTestId("partner-detail-dialog")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(unmountTrigger));

    // Role-portrait editor: radiogroup arrow keys move focus + save; Home/End jump; fallback restores auto.
    const changeAvatarBtn = within(dialog).getByTestId("change-avatar-btn") as HTMLButtonElement;
    changeAvatarBtn.focus();
    fireEvent.click(changeAvatarBtn);
    const avatarDialog = await screen.findByTestId("partner-avatar-dialog");
    const first = within(avatarDialog).getByTestId("avatar-choice-0") as HTMLButtonElement;
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowRight" });
    expect(readAvatar("bot_designer")).toBe(1);
    expect(document.activeElement).toBe(within(avatarDialog).getByTestId("avatar-choice-1"));
    expect(within(avatarDialog).getByTestId("avatar-choice-1").getAttribute("aria-checked")).toBe("true");
    expect(within(avatarDialog).getByTestId("avatar-choice-0").getAttribute("tabindex")).toBe("-1");
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "End" });
    expect(readAvatar("bot_designer")).toBe(14);
    expect(document.activeElement).toBe(within(avatarDialog).getByTestId("avatar-choice-14"));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Home" });
    expect(readAvatar("bot_designer")).toBe(0);
    fireEvent.click(within(avatarDialog).getByTestId("avatar-restore-auto-btn"));
    expect(readAvatar("bot_designer")).toBeNull();
    expect(within(avatarDialog).getByTestId("avatar-choice-0").getAttribute("aria-checked")).toBe("false");
    fireEvent.click(within(avatarDialog).getByTestId("avatar-editor-close-btn"));
    await waitFor(() => expect(screen.queryByTestId("partner-avatar-dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(changeAvatarBtn));
    // Sanity: a valid saved avatar is reported as local, an invalid one never fakes local.
    expect(saveAvatar("bot_designer", 2)).toBeNull();
    expect(readAvatar("bot_designer")).toBe(2);

    // Escape on the partner detail closes it and returns focus to the card trigger.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("partner-detail-dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("05. 脏长期设定守卫：Escape 先弹单层守卫不丢稿；取消保留；保存成功后才关闭浮窗；权限入口真实跳转", async () => {
    const server = createMockServer();
    installMountPatch(server, server.state);
    const onOpenSettings = vi.fn();
    const view = render(<LivePartnersPage onOpenSheHome={noop} onOpenSettings={onOpenSettings} />);
    const dialog = await openDesignerDetail();
    fireEvent.click(within(dialog).getByTestId("detail-tab-memory"));
    const input = await within(dialog).findByTestId("principles-input");
    await waitFor(() => expect((input as HTMLTextAreaElement).value.length).toBeGreaterThan(0));
    fireEvent.change(input, { target: { value: "尚未保存的长期设定草稿" } });

    fireEvent.keyDown(window, { key: "Escape" });
    const guard = await screen.findByTestId("leave-guard-dialog");
    expect(text(guard)).toContain("离开当前修订草稿？");
    expect(screen.getByTestId("partner-detail-dialog")).toBeTruthy();
    fireEvent.click(screen.getByTestId("leave-guard-cancel"));
    await waitFor(() => expect(screen.queryByTestId("leave-guard-dialog")).toBeNull());
    expect((screen.getByTestId("principles-input") as HTMLTextAreaElement).value).toBe("尚未保存的长期设定草稿");
    expect(server.state.calls.filter((call) => call.method === "POST" && call.path.includes("/long-term/"))).toHaveLength(0);

    fireEvent.keyDown(window, { key: "Escape" });
    await screen.findByTestId("leave-guard-dialog");
    expect(screen.getByTestId("leave-guard-save").textContent).toBe("保存设定并离开");
    fireEvent.click(screen.getByTestId("leave-guard-save"));
    await waitFor(() => expect(screen.queryByTestId("partner-detail-dialog")).toBeNull());
    const saves = server.state.calls.filter((call) => call.method === "POST" && call.path.startsWith("/w3/partner/bots/bot_designer/long-term/"));
    expect(saves.length).toBeGreaterThanOrEqual(1);
    expect(saves[0]!.body).toMatchObject({ body: "尚未保存的长期设定草稿" });

    // Reopen and verify the read-only permissions summary + real settings jump.
    const reopened = await openDesignerDetail();
    fireEvent.click(within(reopened).getByTestId("detail-tab-perm"));
    await within(reopened).findByText("library.read");
    expect(within(reopened).getByTestId("detail-lens-perm").textContent).not.toContain("保存策略");
    fireEvent.click(within(reopened).getByTestId("perm-go-settings"));
    expect(onOpenSettings).toHaveBeenCalledWith("security");
    expect(text(screen.getByTestId("perm-notice"))).toContain("设置");
    // The host owns top-level navigation: once the page turns inactive the dialog cleans itself up.
    view.rerender(<LivePartnersPage onOpenSheHome={noop} onOpenSettings={onOpenSettings} isActive={false} />);
    await waitFor(() => expect(screen.queryByTestId("partner-detail-dialog")).toBeNull());
  });

  it("06. 旧深链兼容：空 botId 直达未挂载职能；botId+tab 打开对应伙伴浮窗；未知职能诚实提示并 ack", async () => {
    const server = createMockServer();
    installMountPatch(server, server.state);
    addUnmountedFunctions(server.state);
    const handled = vi.fn();
    const { rerender } = render(
      <LivePartnersPage
        onOpenSheHome={noop}
        navTarget={{ botId: "", functionId: "fn-unm-pub", seq: 1 }}
        onNavTargetHandled={handled}
      />,
    );
    const workshop = await screen.findByTestId("revision-workshop");
    expect(workshop.textContent).toContain("未挂载已发布职能");
    expect(screen.queryByTestId("partner-detail-dialog")).toBeNull();
    expect(screen.queryByTestId("nav-notice")).toBeNull();
    await waitFor(() => expect(handled).toHaveBeenCalledWith(1));

    rerender(
      <LivePartnersPage
        onOpenSheHome={noop}
        navTarget={{ botId: "bot_designer", tab: "permissions", seq: 2 }}
        onNavTargetHandled={handled}
      />,
    );
    const dialog = await screen.findByTestId("partner-detail-dialog");
    expect(within(dialog).getByTestId("detail-tab-perm").getAttribute("aria-selected")).toBe("true");
    expect(text(within(dialog).getByTestId("lens-detail-view"))).toContain("体验设计师");
    await waitFor(() => expect(handled).toHaveBeenCalledWith(2));

    rerender(
      <LivePartnersPage
        onOpenSheHome={noop}
        navTarget={{ botId: "bot_designer", functionId: "fn-totally-absent", seq: 3 }}
        onNavTargetHandled={handled}
      />,
    );
    const notice = await screen.findByTestId("nav-notice");
    expect(text(notice)).toContain("未找到对应职能");
    expect(screen.getByTestId("partner-detail-dialog")).toBeTruthy();
    expect(within(screen.getByTestId("partner-detail-dialog")).getByTestId("nav-notice")).toBe(notice);
    expect(screen.queryByTestId("revision-workshop")).toBeNull();
    await waitFor(() => expect(handled).toHaveBeenCalledWith(3));

    rerender(
      <LivePartnersPage onOpenSheHome={noop} navTarget={{ botId: "bot_missing", seq: 4 }} onNavTargetHandled={handled} />,
    );
    await waitFor(() => expect(text(screen.getByTestId("nav-notice"))).toContain("未找到这位伙伴"));
    await waitFor(() => expect(handled).toHaveBeenCalledWith(4));
  });

  it("07. 紧凑工作台：单工具条一行配置、步骤头固定、画布初始不自动下滚、左栏不再被其他内容挤压、门为浮层", async () => {
    const server = createMockServer();
    const proposed = makeRevision({
      revisionId: "rev-design-4",
      functionId: "fn-design",
      revision: 4,
      status: "proposed",
      body: "审阅中的正文",
      steps: [makeStep({ stepId: "step_proposed_1", ordinal: 1, title: "审阅中的步骤", acceptance: "审阅标准" })],
      whyChange: "审阅提案",
      predictionJson: { summary: "预期", criteriaSummary: "标准" },
    });
    server.state.details["fn-design"]!.revisions = [proposed, ...(server.state.details["fn-design"]!.revisions ?? [])];
    installMountPatch(server, server.state);
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerWorkshop();

    // Single compact toolbar replaces the old crumbs/tools rows and the separate banner rows.
    expect(document.querySelector(".sfp-ws-top")).toBeNull();
    const toolbar = document.querySelector(".sfp-ws-versionbar.sfp-ws-toolbar") as HTMLElement;
    expect(toolbar).toBeTruthy();
    expect(toolbar.textContent).toContain("体验设计师");
    expect(toolbar.textContent).toContain("交互与视觉设计");
    for (const id of ["version-draft", "version-online", "workshop-status", "new-revision-btn", "ai-draft-btn", "merge-fn-btn", "ws-info-btn", "proposed-banner", "proposed-new-draft-btn"]) {
      expect(within(toolbar).getByTestId(id)).toBeTruthy();
    }
    expect(screen.queryByTestId("history-view-banner")).toBeNull();
    // Only one visible「新建草稿」action in locked-proposed state; the other is sr-only (not display:none).
    const newRev = within(toolbar).getByTestId("new-revision-btn");
    expect(newRev.className).toContain("sfp-sr-only");
    expect((within(toolbar).getByTestId("ai-draft-btn") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).disabled).toBe(true);
    expect(text(screen.getByTestId("workshop-status"))).toBe("审阅中 · 只读");
    expect(text(screen.getByTestId("proposed-banner"))).toContain("正在审阅中");
    expect(text(screen.getByTestId("proposed-banner"))).not.toContain("修订 v4 正在审阅中（只读查看");

    // Long/popover notes are still in the DOM but live in a small configuration popover.
    const honest = screen.getByTestId("ai-honest-note");
    expect(honest.textContent).toContain("真实后台任务");
    expect(screen.getByTestId("regression-mode-note").textContent).toContain("真实记分卡");
    const popover = honest.closest(".sfp-ws-info-popover")!;
    expect(popover.classList.contains("is-hidden")).toBe(true);
    fireEvent.click(screen.getByTestId("ws-info-btn"));
    expect(popover.classList.contains("is-hidden")).toBe(false);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(popover.classList.contains("is-hidden")).toBe(true);

    // Rail keeps only steps; content tabs moved to the canvas strip; step header is fixed above the scroll area.
    const rail = screen.getByTestId("steps-rail");
    expect(rail.querySelector(".sfp-rail-nodes")).toBeNull();
    expect(within(rail).queryByTestId("mid-tab-body")).toBeNull();
    const canvas = screen.getByTestId("edit-canvas");
    expect(within(canvas).getByTestId("mid-tab-steps")).toBeTruthy();
    expect(within(canvas).getByTestId("mid-tab-body")).toBeTruthy();
    expect(within(canvas).getByTestId("mid-tab-reasons")).toBeTruthy();
    const scroller = screen.getByTestId("canvas-scroll");
    expect(scroller.contains(screen.getByTestId("step-name-input"))).toBe(false);
    expect(canvas.contains(screen.getByTestId("step-name-input"))).toBe(true);
    const styles = readFileSync(path.resolve(process.cwd(), "src/client/components/partners/partnersStyles.ts"), "utf8");
    expect(styles).toMatch(/\.sfp-ws-versionbar\s*\{[^}]*padding-left:\s*24px[^}]*padding-right:\s*24px/);
    expect(styles).toMatch(/\.sfp-ws-body\s*\{[^}]*padding:\s*10px 24px 8px/);
    expect(styles).toMatch(/\.sfp-ws-body-content\s*>\s*\.sfp-ws-rail\s*\{[^}]*width:\s*292px[^}]*min-width:\s*292px/);
    expect(styles).toMatch(/\.sfp-gate-panel\s*\{[^}]*position:\s*absolute/);
    expect(styles).toMatch(/\.sfp-ws-dock\s*\{[^}]*min-height:\s*50px/);
    expect(styles).toMatch(/\.sfp-prompt-canvas\s+\.sf-ui-textarea\s*\{[^}]*min-height:\s*112px/);
    expect(styles).not.toMatch(/\[data-gate-open="true"\][^{]*\{[^}]*grid-template-columns/);
  });

  it("08. 草稿态工作台：初始 scrollTop 为 0、切换步骤回到顶部、可打开真实发布门且主按钮仍在底栏；门为浮层不改变网格", async () => {
    const server = createMockServer();
    installMountPatch(server, server.state);
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerWorkshop();
    const scroller = screen.getByTestId("canvas-scroll");
    expect(scroller.scrollTop).toBe(0);
    // Simulate a manual scroll then select another step: the canvas resets to the top instead of jumping to criteria.
    scroller.scrollTop = 120;
    fireEvent.click(screen.getByTestId("step-select-1"));
    await waitFor(() => expect(scroller.scrollTop).toBe(0));
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("铺陈海雾底色与远景");
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).disabled).toBe(false);

    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    const gate = await screen.findByTestId("publish-gate");
    const dock = screen.getByTestId("workshop-dock");
    expect(within(gate).getAllByRole("button").map((btn) => btn.getAttribute("data-testid"))).toEqual(["gate-edit-more"]);
    expect(within(dock).getByTestId("gate-approve")).toBeTruthy();
    expect((within(dock).getByTestId("gate-approve") as HTMLButtonElement).disabled).toBe(false);
    expect(text(within(dock).getByTestId("gate-approve"))).toBe("确认签字发布");
    expect(screen.getByTestId("revision-workshop").contains(gate)).toBe(true);
    expect(server.state.details["fn-design"]!.currentRevisionId).toBe("rev-design-3");
    fireEvent.click(screen.getByTestId("gate-edit-more"));
    await waitFor(() => expect(screen.queryByTestId("publish-gate")).toBeNull());
    expect(screen.getByTestId("submit-publish-btn")).toBeTruthy();
  });
});
