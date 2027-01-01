// @vitest-environment jsdom
/**
 * S1 「现场」深入真接口回归（`tests/soul-s1-field-flows.test.tsx`）。
 *
 * 覆盖：说说怎么改 / 第三种想法（queued 与 running 回执、失败不假成功）、图片批注
 * 快照前置流程、项目资料五能力（快照 / 待确认 / 版本 / 来源 / 共享 / 凭据元信息与授权 /
 * 新增 / 关联 / 失败报错、绝不调 reveal）、项目设置（目标、解绑/重绑/添加绑定、花名册
 * 岗位与项目经理交接确认、参数、KR 治理）、全部作品原地来路与聚焦、离开守卫。
 */
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FieldSpacePage } from "../src/client/field/index.ts";
import { FIELD_CSS } from "../src/client/field/styles.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { makeBackend, LAST_SPACE_KEY, type MockBackend } from "./soul-s1-mock-backend.ts";

configure({ asyncUtilTimeout: 8000 });

let backend: MockBackend;

function reducedMotionMatchMedia(query: string): MediaQueryList {
  return {
    matches: /prefers-reduced-motion/i.test(query),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  } as unknown as MediaQueryList;
}

beforeEach(() => {
  clearSuperfishCache();
  window.sessionStorage.clear();
  vi.stubGlobal("matchMedia", reducedMotionMatchMedia);
  backend = makeBackend();
  vi.stubGlobal("fetch", backend.fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  clearSuperfishCache();
  window.sessionStorage.clear();
});

async function openSpaceA(): Promise<void> {
  window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
}

async function openSettings(): Promise<void> {
  await openSpaceA();
  render(<FieldSpacePage />);
  await screen.findByRole("heading", { level: 2, name: "晨光短片主视觉" });
  fireEvent.click(document.getElementById("field-tab-settings")!);
  await screen.findByRole("heading", { level: 2, name: "目标文档" });
}

/** 项目设置左列现在是真子页导航：右侧只渲染当前子页，先点左列对应按钮再断言。 */
function openSettingsSubpage(id: "goal" | "sessions" | "roster" | "params" | "collab" | "governance"): void {
  const btn = document.querySelector<HTMLButtonElement>(`.sf-field-anchor-btn[data-anchor-target="${id}"]`);
  if (!btn) throw new Error(`settings subpage ${id} not found`);
  fireEvent.click(btn);
}

/** 现场临时消息已迁到共享 Feedback 独立浮层（portal 到本页，不挤占布局）。 */
function fieldFeedbackText(): string {
  return document.querySelector<HTMLElement>(".sf-field-root .sf-feedback")?.textContent ?? "";
}

async function openFiles(): Promise<HTMLElement> {
  await openSpaceA();
  const utils = render(<FieldSpacePage />);
  await screen.findByRole("heading", { level: 2, name: "晨光短片主视觉" });
  fireEvent.click(document.getElementById("field-tab-files")!);
  await screen.findByRole("heading", { level: 2, name: "项目资料" });
  await waitFor(() => expect(utils.container.querySelector('[data-item-id="lib-doc"]')).toBeTruthy());
  return utils.container;
}

describe("S1 现场 · 想法投递（说说怎么改 / 第三种想法）", () => {
  it("queued 只写「已进入投递队列，等待会话确认接手」，绝不写已送达；running 才写已送达", async () => {
    backend.flags.askMode = "queued";
    await openSpaceA();
    render(<FieldSpacePage />);
    await screen.findByRole("heading", { level: 2, name: "晨光短片主视觉" });

    fireEvent.change(screen.getByLabelText("修改想法"), { target: { value: "标题再大一点，底色更暖" } });
    fireEvent.click(screen.getByText("提交修改想法"));
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/n1/outcomes/out-a1/ask")).toHaveLength(1));
    const body = backend.callsTo("POST", "/superfish/api/n1/outcomes/out-a1/ask")[0]!.body;
    expect(body.text).toBe("标题再大一点，底色更暖");
    expect(body.isRevision).toBe(true);
    expect(body.targetSessionUids).toEqual(["s-a-work"]);
    expect(body.timecodeSec).toBeUndefined();

    const receipt = await screen.findByTestId("field-ask-receipt");
    expect(receipt.textContent).toContain("已进入投递队列，等待会话确认接手");
    expect(receipt.textContent).not.toContain("已送达");
    await waitFor(() => expect((screen.getByLabelText("修改想法") as HTMLTextAreaElement).value).toBe(""));

    // 第三种想法: isRevision=false, text prefixed honestly; running mode shows the delivered wording.
    backend.flags.askMode = "running";
    fireEvent.change(screen.getByLabelText("修改想法"), { target: { value: "另一种构图" } });
    fireEvent.click(screen.getByRole("button", { name: "只是提个想法" }));
    expect(screen.getByLabelText("第三种想法")).toBeTruthy();
    fireEvent.click(screen.getByText("提交这个想法"));
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/n1/outcomes/out-a1/ask")).toHaveLength(2));
    const second = backend.callsTo("POST", "/superfish/api/n1/outcomes/out-a1/ask")[1]!.body;
    expect(second.isRevision).toBe(false);
    expect(second.text).toBe("另一种想法：另一种构图");
    await waitFor(() => expect(screen.getByTestId("field-ask-receipt").textContent).toContain("已送达，伙伴正在处理"));
  });

  it("想法投递失败：role=alert 显示后端原文，草稿保留，不写成功状态", async () => {
    backend.flags.failAsk = true;
    await openSpaceA();
    render(<FieldSpacePage />);
    await screen.findByRole("heading", { level: 2, name: "晨光短片主视觉" });
    const beforeEvents = backend.spaces[0].outcomes[0].events.length;

    fireEvent.change(screen.getByLabelText("修改想法"), { target: { value: "这一条会投递失败" } });
    fireEvent.click(screen.getByText("提交修改想法"));
    const err = await screen.findByTestId("field-ask-error");
    expect(err.getAttribute("role")).toBe("alert");
    expect(err.textContent).toContain("想法投递暂时失败");
    expect((screen.getByLabelText("修改想法") as HTMLTextAreaElement).value).toBe("这一条会投递失败");
    expect((document.getElementById("field-ask-submit") as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByTestId("field-ask-receipt")).toBeNull();
    expect(backend.spaces[0].outcomes[0].events.length).toBe(beforeEvents);
    expect(backend.spaces[0].outcomes[0].status).toBe("review");
  });
});

describe("S1 现场 · 图片批注（快照前置 + 真实 body/anchor）", () => {
  it("无快照时先 POST artifact-snapshots 再 POST artifact-annotations，成功后刷新批注到伙伴来话", async () => {
    await openSpaceA();
    const { container } = render(<FieldSpacePage />);
    await screen.findByRole("heading", { level: 2, name: "晨光短片主视觉" });

    fireEvent.click(container.querySelector('[data-version-id="d-a1"]')!);
    await waitFor(() => expect(container.querySelector('[data-version-id="d-a1"]')?.getAttribute("data-active")).toBe("true"));
    await waitFor(() => expect(container.querySelector('img[src="/superfish/api/n1/file?deliveryId=d-a1"]')).toBeTruthy());

    fireEvent.change(screen.getByLabelText("给这一版加一条批注"), { target: { value: "标题和画面的左边距太近" } });
    fireEvent.click(document.getElementById("field-annotate-btn")!);
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/n1/projects/p-a/artifact-annotations")).toHaveLength(1));

    const snapshotCalls = backend.callsTo("POST", "/superfish/api/n1/projects/p-a/artifact-snapshots");
    expect(snapshotCalls).toHaveLength(1);
    expect(snapshotCalls[0]!.body).toEqual({ deliveryId: "d-a1" });
    const call = backend.callsTo("POST", "/superfish/api/n1/projects/p-a/artifact-annotations")[0]!;
    expect(call.body.deliveryId).toBe("d-a1");
    expect(call.body.body).toBe("标题和画面的左边距太近");
    expect(call.body.anchor).toEqual({ kind: "rect", x: 0, y: 0, w: 1, h: 1 });

    const snapIdx = backend.calls.findIndex((c) => c.path.endsWith("/artifact-snapshots"));
    const annIdx = backend.calls.findIndex((c) => c.path.endsWith("/artifact-annotations"));
    expect(snapIdx).toBeGreaterThanOrEqual(0);
    expect(annIdx).toBeGreaterThan(snapIdx);

    expect(await screen.findByText("标题和画面的左边距太近")).toBeTruthy();
    expect((screen.getByLabelText("给这一版加一条批注") as HTMLInputElement).value).toBe("");
  });

  it("批注提交失败：role=alert 显示真实错误，批注文字保留在输入框", async () => {
    backend.flags.failAnnotation = true;
    await openSpaceA();
    render(<FieldSpacePage />);
    await screen.findByRole("heading", { level: 2, name: "晨光短片主视觉" });
    fireEvent.change(screen.getByLabelText("给这一版加一条批注"), { target: { value: "这条批注会失败" } });
    fireEvent.click(document.getElementById("field-annotate-btn")!);
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/n1/projects/p-a/artifact-annotations")).toHaveLength(1));
    await waitFor(() => expect(fieldFeedbackText()).toContain("批注没有提交成功"));
    const feedback = document.querySelector<HTMLElement>(".sf-field-root .sf-feedback")!;
    expect(feedback.getAttribute("data-tone")).toBe("danger");
    expect(feedback.querySelector('[role="alert"]')).toBeTruthy();
    expect((screen.getByLabelText("给这一版加一条批注") as HTMLInputElement).value).toBe("这条批注会失败");
    expect(backend.spaces[0].views["d-a2"].annotations).toHaveLength(1); // unchanged: only the seeded annotation
  });
});

describe("S1 现场 · 项目资料五能力", () => {
  it("快照 + 待确认队列确认收录 + 版本/来源核对 + 共享走真实 /library", async () => {
    const container = await openFiles();
    expect(
      backend.calls.some((c) => c.method === "GET" && c.path === "/superfish/api/library" && c.search.includes("projectId=p-a")),
    ).toBe(true);
    expect(screen.getByText("待你确认收录 · 1 项")).toBeTruthy();

    // pending queue: accept via real action; only then leaves the queue
    const strip = container.querySelector(".sf-field-pending-strip") as HTMLElement;
    fireEvent.click(within(strip).getByRole("button", { name: "确认收录" }));
    await waitFor(() => expect(backend.calls.some((c) => c.method === "POST" && c.path === "/superfish/api/library" && c.body?.action === "accept")).toBe(true));
    const acceptCall = backend.calls.find((c) => c.method === "POST" && c.path === "/superfish/api/library" && c.body?.action === "accept")!;
    expect(acceptCall.body).toMatchObject({ action: "accept", projectId: "p-a", id: "lib-pending", version: 1 });
    await waitFor(() => expect(screen.queryByText("待你确认收录 · 1 项")).toBeNull());
    expect(container.querySelector('[data-item-id="lib-pending"]')?.getAttribute("data-state")).toBe("active");

    // open doc card in the A3 side panel
    fireEvent.click(container.querySelector('[data-item-id="lib-doc"]')!);
    const panel = await screen.findByRole("region", { name: "分镜脚本" });
    expect(within(panel).getByText("来源已有更新")).toBeTruthy();

    fireEvent.click(within(panel).getByRole("tab", { name: "来源" }));
    expect(await within(panel).findByText("来源正文：这是真实的来源内容，用于核对。")).toBeTruthy();
    expect(backend.calls.some((c) => c.method === "GET" && c.path === "/superfish/api/library/source" && c.search.includes("id=lib-doc"))).toBe(true);

    fireEvent.click(within(panel).getByRole("tab", { name: "版本" }));
    expect(await within(panel).findByText(/初版分镜说明/)).toBeTruthy();
    expect(backend.calls.some((c) => c.method === "GET" && c.path === "/superfish/api/library/history" && c.search.includes("id=lib-doc"))).toBe(true);

    fireEvent.click(within(panel).getByRole("tab", { name: "详情" }));
    fireEvent.click(within(panel).getByRole("button", { name: "共享给本现场成员" }));
    await waitFor(() => expect(backend.calls.some((c) => c.body?.action === "share")).toBe(true));
    const shareCall = backend.calls.find((c) => c.body?.action === "share")!;
    expect(shareCall.body).toEqual({ action: "share", projectId: "p-a", id: "lib-doc", version: 2, shared: true });
    await waitFor(() => expect(within(panel).getByText(/已共享给本现场成员阅读/)).toBeTruthy());

    fireEvent.click(within(panel).getByRole("button", { name: "关闭侧舱" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "分镜脚本" })).toBeNull());
  });

  it("凭据：只显名称与元信息、全局凭据 · 仅引用 → 打开密码与凭证只走 onOpenCredentials、按会话授权；新增资料 / 关联已有凭据 / 失败报错；绝不调 reveal", async () => {
    const credentialCalls: number[] = [];
    const settingsCalls: Array<[string | undefined, string | undefined]> = [];
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const { container } = render(
      <FieldSpacePage
        onOpenCredentials={() => credentialCalls.push(1)}
        onOpenSettings={(section, anchor) => settingsCalls.push([section, anchor])}
      />,
    );
    await screen.findByRole("heading", { level: 2, name: "晨光短片主视觉" });
    fireEvent.click(document.getElementById("field-tab-files")!);
    await screen.findByRole("heading", { level: 2, name: "项目资料" });
    await waitFor(() => expect(container.querySelector('[data-item-id="lib-cred"]')).toBeTruthy());

    // credential panel: metadata only, global-reference hierarchy, credentials open via callback only, per-session grant
    fireEvent.click(container.querySelector('[data-item-id="lib-cred"]')!);
    const credPanel = await screen.findByRole("region", { name: "图床发布凭据" });
    expect(within(credPanel).getByText(/这是凭据类资料/)).toBeTruthy();
    expect(within(credPanel).getByText("全局凭据 · 仅引用")).toBeTruthy();
    expect(within(credPanel).queryByText(/secret/i)).toBeNull();
    expect(within(credPanel).queryByText(/去设置管理/)).toBeNull();
    expect(within(credPanel).queryByText(/资料与存储/)).toBeNull();
    fireEvent.click(within(credPanel).getByRole("button", { name: /打开密码与凭证/ }));
    expect(credentialCalls).toEqual([1]);
    expect(settingsCalls).toEqual([]);

    fireEvent.click(within(credPanel).getByRole("button", { name: "画面组 · 视觉伙伴" }));
    fireEvent.click(within(credPanel).getByRole("button", { name: "保存授权" }));
    await waitFor(() => expect(backend.calls.some((c) => c.body?.action === "grant")).toBe(true));
    const grantCall = backend.calls.find((c) => c.body?.action === "grant")!;
    expect(grantCall.body).toEqual({
      action: "grant", projectId: "p-a", id: "lib-cred", version: 3,
      readers: [{ sessionUid: "s-a-work", botId: "bot-a-work", membershipId: "m-a-work" }],
    });
    await waitFor(() => expect(within(credPanel).getByText(/已授权给：画面组 · 视觉伙伴/)).toBeTruthy());
    fireEvent.click(within(credPanel).getByRole("button", { name: "关闭侧舱" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "图床发布凭据" })).toBeNull());

    // new material dialog → real save
    fireEvent.click(document.getElementById("field-lib-new-btn")!);
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("资料标题"), { target: { value: "色彩规范" } });
    fireEvent.change(within(dialog).getByLabelText("位置或链接"), { target: { value: "docs/colors.md" } });
    fireEvent.change(within(dialog).getByLabelText("说明"), { target: { value: "统一的色彩与字号规范" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存资料" }));
    await waitFor(() => expect(backend.calls.some((c) => c.body?.action === "save")).toBe(true));
    const saveCall = backend.calls.find((c) => c.body?.action === "save")!;
    expect(saveCall.body).toMatchObject({
      action: "save", projectId: "p-a",
      input: { kind: "document", title: "色彩规范", location: "docs/colors.md", note: "统一的色彩与字号规范" },
    });
    expect(saveCall.body.input.account).toBeUndefined();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(screen.getAllByText("色彩规范").length).toBeGreaterThanOrEqual(1));
    // close the auto-opened panel for the new material
    for (const closeBtn of screen.queryAllByRole("button", { name: "关闭侧舱" })) fireEvent.click(closeBtn);
    await waitFor(() => expect(screen.queryAllByRole("button", { name: "关闭侧舱" })).toHaveLength(0));

    // link an existing global credential
    fireEvent.click(document.getElementById("field-lib-link-btn")!);
    const linkDialog = await screen.findByRole("dialog");
    expect(await within(linkDialog).findByText("全局发布凭据")).toBeTruthy();
    fireEvent.click(within(linkDialog).getByRole("button", { name: "关联到本现场" }));
    await waitFor(() => expect(backend.calls.some((c) => c.body?.action === "link")).toBe(true));
    const linkCall = backend.calls.find((c) => c.body?.action === "link")!;
    expect(linkCall.body).toEqual({ action: "link", projectId: "p-a", id: "cred-global", version: 4, shared: false });
    expect(await within(linkDialog).findByText(/已把这个凭据关联到本现场/)).toBeTruthy();
    fireEvent.click(within(linkDialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(container.querySelector('[data-item-id="cred-global"]')).toBeTruthy());

    // failure path: archive rejected by backend → alert + state unchanged
    backend.flags.failLibraryActions.push("archive");
    fireEvent.click(container.querySelector('[data-item-id="lib-doc"]')!);
    const docPanel = await screen.findByRole("region", { name: "分镜脚本" });
    fireEvent.click(within(docPanel).getByRole("button", { name: "归档" }));
    const panelError = await within(docPanel).findByTestId("field-library-panel-error");
    expect(panelError.getAttribute("role")).toBe("alert");
    expect(panelError.textContent).toContain("模拟失败：archive");
    expect(container.querySelector('[data-item-id="lib-doc"]')?.getAttribute("data-state")).toBe("active");

    // never reveal plaintext
    expect(backend.calls.some((c) => c.path.includes("/library/reveal"))).toBe(false);
  });
});

describe("S1 现场 · 项目设置", () => {
  it("目标文档：保存走 PUT /n1/projects/:id/goal；失败保留草稿，成功后回显服务端内容", async () => {
    await openSettings();
    const trigger = document.getElementById("field-goal-edit-btn")!;
    fireEvent.click(trigger);
    const area = (await screen.findByLabelText("编辑目标文档")) as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: "先完成三张主视觉海报，再剪预告。" } });
    // cancel makes no request
    fireEvent.click(screen.getByRole("button", { name: "取消修改" }));
    expect(backend.callsTo("PUT", "/superfish/api/n1/projects/p-a/goal")).toHaveLength(0);
    expect(screen.getByTestId("field-goal-content").textContent).toContain("完成第三集短片的主视觉与海报");

    fireEvent.click(document.getElementById("field-goal-edit-btn")!);
    fireEvent.change(await screen.findByLabelText("编辑目标文档"), { target: { value: "先完成三张主视觉海报，再剪预告。" } });
    backend.flags.failGoal = true;
    fireEvent.click(document.getElementById("field-goal-save-btn")!);
    const err = await screen.findByTestId("field-goal-error");
    expect(err.getAttribute("role")).toBe("alert");
    expect(err.textContent).toContain("目标保存暂时失败");
    expect((screen.getByLabelText("编辑目标文档") as HTMLTextAreaElement).value).toBe("先完成三张主视觉海报，再剪预告。");
    expect(backend.spaces[0].goal).toBe("完成第三集短片的主视觉与海报");

    backend.flags.failGoal = false;
    fireEvent.click(document.getElementById("field-goal-save-btn")!);
    await waitFor(() => expect(backend.callsTo("PUT", "/superfish/api/n1/projects/p-a/goal")).toHaveLength(2));
    expect(backend.callsTo("PUT", "/superfish/api/n1/projects/p-a/goal")[1]!.body).toEqual({ content: "先完成三张主视觉海报，再剪预告。" });
    await waitFor(() => expect(screen.getByTestId("field-goal-content").textContent).toContain("先完成三张主视觉海报，再剪预告。"));
    expect(screen.queryByLabelText("编辑目标文档")).toBeNull();
    await waitFor(() => expect(fieldFeedbackText()).toContain("目标文档已保存"));
  });

  it("会话归属（复用已验证面板）：两步确认解绑取消零请求，确认走真实 DELETE，重新绑定只认真实返回", async () => {
    await openSettings();
    openSettingsSubpage("sessions");
    const panel = await screen.findByTestId("field-sessions-panel");
    const roster = await within(panel).findByRole("list", { name: "本现场会话归属" });
    const rowOf = (name: string): HTMLElement => within(roster).getByText(name).closest("li") as HTMLElement;
    expect(rowOf("画面组")).toBeTruthy();

    // 取消：零请求
    fireEvent.click(within(rowOf("画面组")).getByRole("button", { name: "解绑" }));
    expect(within(rowOf("画面组")).getByText("解除「画面组」与本现场的绑定？解绑后可重新添加绑定。")).toBeTruthy();
    fireEvent.click(within(rowOf("画面组")).getByRole("button", { name: "取消" }));
    expect(within(rowOf("画面组")).queryByRole("button", { name: "确认解绑" })).toBeNull();
    expect(backend.callsTo("DELETE", "/superfish/api/n1/projects/p-a/sessions/s-a-work")).toHaveLength(0);

    // 真实解绑
    fireEvent.click(within(rowOf("画面组")).getByRole("button", { name: "解绑" }));
    fireEvent.click(within(rowOf("画面组")).getByRole("button", { name: "确认解绑" }));
    await waitFor(() => expect(backend.callsTo("DELETE", "/superfish/api/n1/projects/p-a/sessions/s-a-work")).toHaveLength(1));
    await waitFor(() => expect(within(roster).queryByText("画面组")).toBeNull());
    expect(backend.spaces[0].sessions.some((s: any) => s.sessionUid === "s-a-work")).toBe(false);
    expect(within(panel).getByText(/已解除「画面组」与本现场的绑定/)).toBeTruthy();

    // 真实重新绑定：只有返回里确实还有该会话才显示已重新绑定
    fireEvent.click(within(panel).getByRole("button", { name: "重新绑定" }));
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/n1/projects/p-a/sessions")).toHaveLength(1));
    expect(backend.callsTo("POST", "/superfish/api/n1/projects/p-a/sessions")[0]!.body).toEqual({ hostSessionIds: ["host-a-work"] });
    await waitFor(() => expect(within(panel).getByText("已重新绑定「画面组」与本现场的归属。")).toBeTruthy());
    expect(backend.spaces[0].sessions.some((s: any) => s.hostSessionId === "host-a-work")).toBe(true);
    await waitFor(() => expect(within(roster).getByText("画面组")).toBeTruthy());
  });

  it("复用面板的 R-08 / SessionEditor：选择委托通道未接通的执行位置给出诚实提示，保存携带真实执行配置", async () => {
    await openSettings();
    openSettingsSubpage("sessions");
    const panel = await screen.findByTestId("field-sessions-panel");
    const routeSelect = (await within(panel).findByLabelText(/位置与执行代理/)) as HTMLSelectElement;
    const codexOption = Array.from(routeSelect.options).find((o) => (o.textContent || "").includes("Codex"));
    expect(codexOption).toBeTruthy();
    expect(codexOption!.textContent).toContain("委托通道未接通");
    fireEvent.change(routeSelect, { target: { value: codexOption!.value } });
    const alert = await within(panel).findByRole("alert");
    expect(alert.textContent).toContain("委托投递通道当前未接通");
    expect(alert.textContent).toContain("不会自动投递执行");
    expect(alert.textContent).toContain("ACP 启动配置未配置");

    fireEvent.click(within(panel).getByRole("button", { name: "保存会话设置" }));
    await waitFor(() => expect(backend.callsTo("PATCH", "/superfish/api/n1/projects/p-a/sessions/s-a-pm")).toHaveLength(1));
    const body = backend.callsTo("PATCH", "/superfish/api/n1/projects/p-a/sessions/s-a-pm")[0]!.body;
    expect(body).toMatchObject({
      role: "pm", streamId: null, locationGroup: "local", deviceId: null,
      executorKind: "codex", executorModel: "开发一号", shareRule: "confirm_each",
    });
    await waitFor(() => expect(within(panel).getByText(/已保存配置（该委托通道当前未接通，不会自动投递执行）/)).toBeTruthy());
    expect(backend.spaces[0].sessions.find((s: any) => s.sessionUid === "s-a-pm").executorKind).toBe("codex");
  });

  it("绑定现有会话（复用 BindSessions）：候选搜索、执行模型、给智能体的备注；高级模式挂载 SessionLinkForm；入口可开一步新建会话", async () => {
    await openSettings();
    openSettingsSubpage("sessions");
    const panel = await screen.findByTestId("field-sessions-panel");
    const advancedBtn = await within(panel).findByRole("button", { name: "高级模式" });
    fireEvent.click(advancedBtn);
    expect(within(panel).getByTestId("agent-link-advanced")).toBeTruthy();
    expect(within(panel).getByRole("region", { name: "智能体接续" })).toBeTruthy();
    fireEvent.click(advancedBtn);

    fireEvent.click(within(panel).getByRole("button", { name: "绑定会话" }));
    const search = (await within(panel).findByLabelText("搜索可绑定会话")) as HTMLInputElement;
    fireEvent.change(search, { target: { value: "待绑定" } });
    expect(within(panel).queryByRole("checkbox", { name: /另一个候选会话/ })).toBeNull();
    fireEvent.click(await within(panel).findByRole("checkbox", { name: /待绑定的新会话/ }));
    const modelSelect = (await within(panel).findByLabelText("执行模型（可选）")) as HTMLSelectElement;
    await waitFor(() => expect(Array.from(modelSelect.options).some((o) => o.value === "对话二号")).toBe(true));
    fireEvent.change(modelSelect, { target: { value: "对话二号" } });
    fireEvent.change(within(panel).getByLabelText("给智能体的备注"), { target: { value: "请先看分镜脚本" } });
    fireEvent.click(within(panel).getByRole("button", { name: "绑定所选会话" }));
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/n1/projects/p-a/sessions")).toHaveLength(1));
    expect(backend.callsTo("POST", "/superfish/api/n1/projects/p-a/sessions")[0]!.body).toEqual({ hostSessionIds: ["host-new-1"], executorModel: "对话二号" });
    const bound = backend.spaces[0].sessions.find((s: any) => s.hostSessionId === "host-new-1");
    expect(bound).toBeTruthy();
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/n1/rail/notes")).toHaveLength(1));
    expect(backend.callsTo("POST", "/superfish/api/n1/rail/notes")[0]!.body).toMatchObject({
      sessionUid: bound.sessionUid, title: "给智能体的备注", body: "请先看分镜脚本", shareWithBot: true, syncToLibrary: false,
    });
    await waitFor(() => expect(within(panel).queryByText("绑定现有会话")).toBeNull());
    await waitFor(() => expect(within(panel).getByRole("list", { name: "本现场会话归属" }).textContent).toContain("待绑定的新会话"));

    // QuickSessionDialog：搜索不到匹配时提供一步新建并绑定入口
    fireEvent.click(within(panel).getByRole("button", { name: "绑定会话" }));
    const search2 = (await within(panel).findByLabelText("搜索可绑定会话")) as HTMLInputElement;
    fireEvent.change(search2, { target: { value: "全新的一步会话" } });
    const createBtn = await within(panel).findByRole("button", { name: /用「全新的一步会话」新建并绑定会话/ });
    fireEvent.click(createBtn);
    expect(await screen.findByText("一步新建并绑定项目会话")).toBeTruthy();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("解绑失败与重绑异常：DELETE 失败保留行并可重试；绑定返回不含目标会话时不显示已重新绑定", async () => {
    await openSettings();
    openSettingsSubpage("sessions");
    const panel = await screen.findByTestId("field-sessions-panel");
    const roster = await within(panel).findByRole("list", { name: "本现场会话归属" });
    const row = (): HTMLElement => within(roster).getByText("画面组").closest("li") as HTMLElement;

    backend.flags.failUnbind = true;
    fireEvent.click(within(row()).getByRole("button", { name: "解绑" }));
    fireEvent.click(within(row()).getByRole("button", { name: "确认解绑" }));
    const alert = await within(row()).findByRole("alert");
    expect(alert.textContent).toContain("解绑失败");
    expect(alert.textContent).toContain("服务暂不可用");
    expect(within(roster).getByText("画面组")).toBeTruthy();
    expect(within(row()).getByRole("button", { name: "确认解绑" })).toBeTruthy();

    backend.flags.failUnbind = false;
    fireEvent.click(within(row()).getByRole("button", { name: "确认解绑" }));
    await waitFor(() => expect(within(roster).queryByText("画面组")).toBeNull());
    expect(within(panel).getByText(/已解除「画面组」与本现场的绑定/)).toBeTruthy();

    backend.flags.failBindReturnEmpty = true;
    fireEvent.click(within(panel).getByRole("button", { name: "重新绑定" }));
    const rebindAlert = await within(panel).findByRole("alert");
    expect(rebindAlert.textContent).toContain("没有找到这个会话");
    expect(within(panel).queryByText(/已重新绑定/)).toBeNull();
    expect(backend.spaces[0].sessions.some((s: any) => s.hostSessionId === "host-a-work")).toBe(false);

    backend.flags.failBindReturnEmpty = false;
    fireEvent.click(within(panel).getByRole("button", { name: "重新绑定" }));
    await waitFor(() => expect(within(panel).getByText("已重新绑定「画面组」与本现场的归属。")).toBeTruthy());
    expect(backend.spaces[0].sessions.some((s: any) => s.hostSessionId === "host-a-work")).toBe(true);
  });
  it("花名册：负责人缺分组时行内选分组再确认；项目经理交接必须显式确认后重试，底层流信息保留", async () => {
    await openSettings();
    openSettingsSubpage("roster");
    const rosterRow = (uid: string): HTMLElement => document.querySelector<HTMLElement>(`[data-roster-row="${uid}"]`)!;

    // PM handover: s-a-work currently leader; promoting to PM requires confirm because s-a-pm is PM
    fireEvent.click(within(rosterRow("s-a-work")).getByRole("button", { name: "项目经理" }));
    await waitFor(() => expect(backend.callsTo("PATCH", "/superfish/api/n1/projects/p-a/sessions/s-a-work")).toHaveLength(1));
    expect(backend.callsTo("PATCH", "/superfish/api/n1/projects/p-a/sessions/s-a-work")[0]!.body).toEqual({ role: "pm" });
    const confirmBtn = await waitFor(() => {
      const el = document.getElementById("field-pm-confirm-s-a-work");
      expect(el).toBeTruthy();
      return el!;
    });
    expect(screen.getByTestId("field-role-error").textContent).toContain("交接");
    expect(backend.spaces[0].sessions.find((s: any) => s.sessionUid === "s-a-work").roleKey).toBe("leader");
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(backend.callsTo("PATCH", "/superfish/api/n1/projects/p-a/sessions/s-a-work")).toHaveLength(2));
    expect(backend.callsTo("PATCH", "/superfish/api/n1/projects/p-a/sessions/s-a-work")[1]!.body).toEqual({ role: "pm", confirmPmHandover: true });
    await waitFor(() => expect(backend.spaces[0].sessions.find((s: any) => s.sessionUid === "s-a-work").roleKey).toBe("pm"));
    await waitFor(() => expect(within(rosterRow("s-a-work")).getByRole("button", { name: "项目经理" }).getAttribute("aria-pressed")).toBe("true"));
    expect(backend.spaces[0].sessions.find((s: any) => s.sessionUid === "s-a-pm").roleKey).toBe("worker");

    // leader without a valid stream opens inline stream picker; default first active stream is used
    fireEvent.click(within(rosterRow("s-a-pm")).getByRole("button", { name: "负责人" }));
    const leaderConfirm = await waitFor(() => {
      const el = document.getElementById("field-leader-confirm-s-a-pm");
      expect(el).toBeTruthy();
      return el!;
    });
    expect(backend.callsTo("PATCH", "/superfish/api/n1/projects/p-a/sessions/s-a-pm")).toHaveLength(0);
    fireEvent.click(leaderConfirm);
    await waitFor(() => expect(backend.callsTo("PATCH", "/superfish/api/n1/projects/p-a/sessions/s-a-pm")).toHaveLength(1));
    expect(backend.callsTo("PATCH", "/superfish/api/n1/projects/p-a/sessions/s-a-pm")[0]!.body).toEqual({ role: "leader", streamId: "st-a1" });
    await waitFor(() => expect(within(rosterRow("s-a-pm")).getByRole("button", { name: "负责人" }).getAttribute("aria-pressed")).toBe("true"));
    expect(backend.spaces[0].sessions.find((s: any) => s.sessionUid === "s-a-pm").streamId).toBe("st-a1");
  });

  it("项目参数：SfSelect 改自动催收轮数 → PUT /settings；失败保留草稿并报错，成功后回显", async () => {
    await openSettings();
    openSettingsSubpage("params");
    const trigger = screen.getByRole("button", { name: "自动催收轮数" });
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("option", { name: "4 轮" }));
    await waitFor(() => expect(screen.getByText("参数有未保存的修改")).toBeTruthy());

    backend.flags.failSettings = true;
    fireEvent.click(document.getElementById("field-params-save-btn")!);
    const err = await screen.findByTestId("field-params-error");
    expect(err.getAttribute("role")).toBe("alert");
    expect(err.textContent).toContain("参数保存暂时失败");
    expect(backend.callsTo("PUT", "/superfish/api/n1/projects/p-a/settings")).toHaveLength(1);
    expect(backend.callsTo("PUT", "/superfish/api/n1/projects/p-a/settings")[0]!.body).toEqual({ managerSessionUid: "s-a-pm", maxNudgeRounds: 4 });
    expect(backend.spaces[0].settings.maxNudgeRounds).toBe(2);
    expect(screen.getByText("参数有未保存的修改")).toBeTruthy();

    backend.flags.failSettings = false;
    fireEvent.click(document.getElementById("field-params-save-btn")!);
    await waitFor(() => expect(backend.spaces[0].settings.maxNudgeRounds).toBe(4));
    await waitFor(() => expect(fieldFeedbackText()).toContain("项目参数已保存"));
    await waitFor(() => expect(screen.queryByText("参数有未保存的修改")).toBeNull());
  });

  it("项目治理：查看交付证据 → 通过使 KR 达成 → 重新开启 → 退役，全部走真实键成果路由", async () => {
    await openSettings();
    openSettingsSubpage("governance");
    await screen.findByRole("heading", { level: 2, name: "项目治理" });
    expect(screen.getByTestId("field-kr-lifecycle-kr-a1").textContent).toBe("待验收");

    fireEvent.click(document.getElementById("field-kr-deliveries-kr-a1")!);
    expect(await screen.findByText(/文件交付 · 待验收/)).toBeTruthy();
    expect(backend.callsTo("GET", "/superfish/api/projects/ka/key-results/kr-a1/deliveries")).toHaveLength(1);

    fireEvent.click(document.getElementById("field-kr-delivery-accept-kr-del-1")!);
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/projects/ka/key-results/kr-a1/deliveries/kr-del-1/accept")).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId("field-kr-lifecycle-kr-a1").textContent).toBe("已达成"));
    await waitFor(() => expect(fieldFeedbackText()).toContain("已达成"));

    fireEvent.click(document.getElementById("field-kr-reopen-kr-a1")!);
    fireEvent.click(document.getElementById("field-kr-reopen-confirm-kr-a1")!);
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/projects/ka/key-results/kr-a1/reopen")).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId("field-kr-lifecycle-kr-a1").textContent).toBe("进行中"));

    fireEvent.click(document.getElementById("field-kr-retire-kr-a1")!);
    fireEvent.click(document.getElementById("field-kr-retire-confirm-kr-a1")!);
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/projects/ka/key-results/kr-a1/retire")).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId("field-kr-lifecycle-kr-a1").textContent).toBe("已退役"));
    expect(backend.spaces[0].keyResults[0].lifecycle).toBe("retired");
  });
});

describe("S1 现场 · 全部作品与原地来路", () => {
  it("成果画廊每件作品一张卡；原地看来路滑出 A3 侧舱；聚焦到推进台回到主舞台选中；去作品库回调", async () => {
    const onGoWorks = vi.fn();
    await openSpaceA();
    const { container } = render(<FieldSpacePage onGoWorks={onGoWorks} />);
    await screen.findByRole("heading", { level: 2, name: "晨光短片主视觉" });

    fireEvent.click(document.getElementById("field-tab-works")!);
    await screen.findByRole("heading", { level: 2, name: "本现场全部作品" });
    const cards = container.querySelectorAll("[data-outcome-id]");
    expect(cards).toHaveLength(2);
    expect(container.querySelector('[data-work-id="out-a1"]')?.textContent).toContain("晨光短片主视觉");
    expect(container.querySelector('[data-work-id="out-a1"]')?.textContent).toContain("2 个版本");

    // in-place origin inspection panel (non-blocking, stays in works lens)
    fireEvent.click(document.getElementById("field-origin-btn-out-a1")!);
    const panel = await screen.findByRole("region", { name: "晨光短片主视觉" });
    expect(within(panel).getByRole("tab", { name: /版本链/ })).toBeTruthy();
    expect(await within(panel).findByText(/第 2 版 · 第二版主视觉/)).toBeTruthy();
    fireEvent.click(within(panel).getByRole("tab", { name: /来路与说明/ }));
    await waitFor(() => expect(panel.textContent).toContain("最初提出的需求"));
    expect(panel.textContent).toContain("做一张晨光主题的主视觉海报");
    expect(panel.textContent).toContain("交付了第二版主视觉");
    // the lens did not change while the side panel is open
    expect(document.getElementById("field-tab-works")?.getAttribute("aria-selected")).toBe("true");

    fireEvent.click(within(panel).getByRole("button", { name: "聚焦到推进台" }));
    await screen.findByRole("heading", { level: 2, name: "晨光短片主视觉" });
    expect(document.getElementById("field-tab-active")?.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(screen.queryByRole("region", { name: "晨光短片主视觉" })).toBeNull());
    expect(container.querySelector('[data-version-id="d-a2"]')?.getAttribute("data-active")).toBe("true");

    // footer entry to the cross-space works gallery
    fireEvent.click(document.getElementById("field-tab-works")!);
    await screen.findByRole("heading", { level: 2, name: "本现场全部作品" });
    fireEvent.click(document.getElementById("field-to-library")!);
    expect(onGoWorks).toHaveBeenCalledTimes(1);
    fireEvent.click(document.getElementById("field-go-to-works")!);
    expect(onGoWorks).toHaveBeenCalledTimes(2);
  });
});

describe("S1 现场 · 离开守卫", () => {
  it("无草稿直接放行；有草稿弹单层确认：继续编辑保留草稿，放弃修改并离开才调用 proceed 并清草稿", async () => {
    await openSpaceA();
    let guard: ((proceed: () => void, reason?: string) => void) | null = null;
    const registerLeaveGuard = (g: (proceed: () => void, reason?: string) => void): (() => void) => {
      guard = g;
      return vi.fn();
    };
    render(<FieldSpacePage registerLeaveGuard={registerLeaveGuard} />);
    await screen.findByRole("heading", { level: 2, name: "晨光短片主视觉" });
    expect(typeof guard).toBe("function");

    const proceedClean = vi.fn();
    guard!(proceedClean);
    expect(proceedClean).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.change(screen.getByLabelText("修改想法"), { target: { value: "先留一句草稿" } });
    const proceedDirty = vi.fn();
    guard!(proceedDirty, "切到作品页前确认");
    const dlg = await screen.findByRole("dialog");
    expect(within(dlg).getByText("还有没提交的草稿")).toBeTruthy();
    expect(proceedDirty).not.toHaveBeenCalled();

    fireEvent.click(within(dlg).getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(proceedDirty).not.toHaveBeenCalled();
    expect((screen.getByLabelText("修改想法") as HTMLTextAreaElement).value).toBe("先留一句草稿");

    guard!(proceedDirty, "切到作品页前确认");
    const dlg2 = await screen.findByRole("dialog");
    fireEvent.click(within(dlg2).getByRole("button", { name: "放弃修改并离开" }));
    await waitFor(() => expect(proceedDirty).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((screen.getByLabelText("修改想法") as HTMLTextAreaElement).value).toBe("");
  });
});


describe("S1 现场 · H-01 花名册负责人 streamId 与 M-07 接近性", () => {
  it("已有有效分组的成员改负责人时必须显式携带该 streamId；改 worker 不清分组", async () => {
    await openSettings();
    openSettingsSubpage("roster");
    const rosterRow = (uid: string): HTMLElement => document.querySelector<HTMLElement>(`[data-roster-row="${uid}"]`)!;
    // s-a-work 当前是带分组 st-a1 的负责人 → 先改为执行成员（后端保留分组）
    fireEvent.click(within(rosterRow("s-a-work")).getByRole("button", { name: "执行成员" }));
    await waitFor(() => expect(backend.callsTo("PATCH", "/superfish/api/n1/projects/p-a/sessions/s-a-work")).toHaveLength(1));
    expect(backend.callsTo("PATCH", "/superfish/api/n1/projects/p-a/sessions/s-a-work")[0]!.body).toEqual({ role: "worker" });
    await waitFor(() => expect(within(rosterRow("s-a-work")).getByRole("button", { name: "执行成员" }).getAttribute("aria-pressed")).toBe("true"));
    expect(backend.spaces[0].sessions.find((s: any) => s.sessionUid === "s-a-work").streamId).toBe("st-a1");
    // 再改回负责人：界面必须显式带 streamId（真后端缺它必 400 STREAM_REQUIRED）
    fireEvent.click(within(rosterRow("s-a-work")).getByRole("button", { name: "负责人" }));
    await waitFor(() => expect(backend.callsTo("PATCH", "/superfish/api/n1/projects/p-a/sessions/s-a-work")).toHaveLength(2));
    expect(backend.callsTo("PATCH", "/superfish/api/n1/projects/p-a/sessions/s-a-work")[1]!.body).toEqual({ role: "leader", streamId: "st-a1" });
    await waitFor(() => expect(within(rosterRow("s-a-work")).getByRole("button", { name: "负责人" }).getAttribute("aria-pressed")).toBe("true"));
  });

  it("没有活跃分组时禁止把成员设为负责人并提示；mock 对缺 streamId 的 leader PATCH 真回 400", async () => {
    backend.spaces[0].streams = [{ streamId: "st-old", name: "旧分组", status: "archived" }];
    await openSettings();
    openSettingsSubpage("roster");
    const row = document.querySelector<HTMLElement>('[data-roster-row="s-a-pm"]')!;
    fireEvent.click(within(row).getByRole("button", { name: "负责人" }));
    expect((await screen.findByTestId("field-role-error")).textContent).toContain("还没有可用的分组");
    expect(backend.calls.filter((c) => c.method === "PATCH" && c.path.includes("/sessions/"))).toHaveLength(0);
    const res = await backend.fetchMock("/superfish/api/n1/projects/p-a/sessions/s-a-pm", { method: "PATCH", body: JSON.stringify({ role: "leader" }) });
    expect(res.status).toBe(400);
    const payload = await res.json();
    expect(payload.ok).toBe(false);
    expect(payload.error.code).toBe("STREAM_REQUIRED");
  });

  it("解绑行/花名册行宽 ≤ 920px、动作紧随信息簇（无 space-between、无 auto 外边距）", () => {
    const rule = (sel: string): string => {
      const escaped = sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const m = FIELD_CSS.match(new RegExp(escaped + "\\s*\\{([^}]*)\\}"));
      return m ? m[1] : "";
    };
    expect(rule(".sf-field-session")).toContain("max-width: 920px");
    expect(rule(".sf-field-session-top")).toContain("justify-content: flex-start");
    expect(rule(".sf-field-session-top")).not.toContain("space-between");
    expect(rule(".sf-field-session-info")).toMatch(/flex:\s*0 1 auto/);
    expect(rule(".sf-field-session-actions")).toContain("margin-left: 8px");
    expect(rule(".sf-field-session-actions")).not.toContain("auto;");
  });
});

describe("S1 现场 · H-02 资料编辑真后端校验对齐", () => {
  it("编辑引用型资料：位置锁定来源、原样回传 ref、绝不带 account；编辑升版本", async () => {
    const container = await openFiles();
    fireEvent.click(container.querySelector('[data-item-id="lib-doc"]')!);
    const panel = await screen.findByRole("region", { name: "分镜脚本" });
    fireEvent.click(within(panel).getByRole("button", { name: "编辑资料" }));
    const dialog = await screen.findByRole("dialog");
    const location = within(dialog).getByLabelText("位置或链接") as HTMLInputElement;
    expect(location.disabled).toBe(true);
    expect(location.value).toBe("docs/storyboard.md");
    expect(within(dialog).queryByLabelText("账号")).toBeNull();
    fireEvent.change(within(dialog).getByLabelText("资料标题"), { target: { value: "分镜脚本（修订）" } });
    fireEvent.change(within(dialog).getByLabelText("说明"), { target: { value: "核对过来源后的新版本" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存修改" }));
    await waitFor(() => expect(backend.calls.some((c) => c.body?.action === "save")).toBe(true));
    const saveCall = backend.calls.find((c) => c.body?.action === "save")!;
    expect(saveCall.body).toEqual({
      action: "save", projectId: "p-a", id: "lib-doc", version: 2,
      input: { kind: "document", title: "分镜脚本（修订）", location: "docs/storyboard.md", note: "核对过来源后的新版本", environment: "正式", ref: { kind: "vault", id: "doc-9" } },
    });
    expect(saveCall.body.input.account).toBeUndefined();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(backend.spaces[0].library.items.find((i: any) => i.id === "lib-doc").version).toBe(3));
    expect(await screen.findByRole("region", { name: "分镜脚本（修订）" })).toBeTruthy();
  });

  it("编辑保存 400：弹窗保持打开、弹窗内 role=alert 显示后端原文、草稿保留可原地重试成功", async () => {
    const container = await openFiles();
    fireEvent.click(container.querySelector('[data-item-id="lib-doc"]')!);
    const panel = await screen.findByRole("region", { name: "分镜脚本" });
    fireEvent.click(within(panel).getByRole("button", { name: "编辑资料" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("资料标题"), { target: { value: "会被后端拒绝的标题" } });
    backend.flags.failLibraryActions.push("save");
    fireEvent.click(within(dialog).getByRole("button", { name: "保存修改" }));
    const err = await within(dialog).findByTestId("field-library-editor-error");
    expect(err.getAttribute("role")).toBe("alert");
    expect(err.textContent).toContain("模拟失败：save");
    expect((within(dialog).getByLabelText("资料标题") as HTMLInputElement).value).toBe("会被后端拒绝的标题");
    expect(backend.spaces[0].library.items.find((i: any) => i.id === "lib-doc").title).toBe("分镜脚本");
    // retry in place after the backend stops failing
    backend.flags.failLibraryActions = (backend.flags.failLibraryActions as string[]).filter((a) => a !== "save");
    fireEvent.click(within(dialog).getByRole("button", { name: "保存修改" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(backend.spaces[0].library.items.find((i: any) => i.id === "lib-doc").title).toBe("会被后端拒绝的标题");
    await waitFor(() => expect(container.querySelector('[data-item-id="lib-doc"]')?.textContent).toContain("会被后端拒绝的标题"));
  });

  it("归档/忽略资料不可编辑（隐藏编辑入口）；恢复后才可再次编辑", async () => {
    const container = await openFiles();
    fireEvent.click(container.querySelector('[data-item-id="lib-doc"]')!);
    const panel = await screen.findByRole("region", { name: "分镜脚本" });
    fireEvent.click(within(panel).getByRole("button", { name: "归档" }));
    await waitFor(() => expect(container.querySelector('[data-item-id="lib-doc"]')?.getAttribute("data-state")).toBe("archived"));
    expect(within(panel).queryByRole("button", { name: "编辑资料" })).toBeNull();
    expect(within(panel).getByRole("button", { name: "恢复" })).toBeTruthy();
    fireEvent.click(within(panel).getByRole("button", { name: "恢复" }));
    await waitFor(() => expect(container.querySelector('[data-item-id="lib-doc"]')?.getAttribute("data-state")).toBe("active"));
    await waitFor(() => expect(within(panel).getByRole("button", { name: "编辑资料" })).toBeTruthy());
  });

  it("新增资料：非便签缺位置本地拦截且不发请求；便签可留空位置并提交 kind=note", async () => {
    await openFiles();
    fireEvent.click(document.getElementById("field-lib-new-btn")!);
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("资料标题"), { target: { value: "配色便签" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存资料" }));
    expect((await within(dialog).findByTestId("field-library-editor-error")).textContent).toContain("请填写资料的位置或链接");
    expect(backend.calls.some((c) => c.body?.action === "save")).toBe(false);
    // switch kind to 便签 (note) → location becomes optional
    fireEvent.click(within(dialog).getByRole("button", { name: "资料类型" }));
    fireEvent.click(await screen.findByRole("option", { name: "便签" }));
    fireEvent.change(within(dialog).getByLabelText("说明"), { target: { value: "只用文字记一条配色意见" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存资料" }));
    await waitFor(() => expect(backend.calls.some((c) => c.body?.action === "save")).toBe(true));
    const saveCall = backend.calls.find((c) => c.body?.action === "save")!;
    expect(saveCall.body.input.kind).toBe("note");
    expect(saveCall.body.input.title).toBe("配色便签");
    expect(saveCall.body.input.location).toBeUndefined();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("mock 对齐真后端：非凭据带账号/缺位置/非 active/缺 ref/位置不符/重复关联均真回 400", async () => {
    const post = async (bodyObj: any) => {
      const res = await backend.fetchMock("/superfish/api/library", { method: "POST", body: JSON.stringify(bodyObj) });
      return { status: res.status, payload: await res.json() };
    };
    let r = await post({ action: "save", projectId: "p-a", input: { kind: "document", title: "带账号资料", location: "docs/a.md", account: "someone" } });
    expect(r.status).toBe(400);
    expect(r.payload.error.message).toContain("凭据库");
    r = await post({ action: "save", projectId: "p-a", input: { kind: "document", title: "缺位置", location: "" } });
    expect(r.status).toBe(400);
    r = await post({ action: "save", projectId: "p-a", shared: false, input: { kind: "document", title: "取消共享", location: "docs/x.md" } });
    expect(r.status).toBe(400);
    r = await post({ action: "save", projectId: "p-a", id: "lib-doc", version: 2, input: { kind: "document", title: "分镜脚本", location: "docs/storyboard.md" } });
    expect(r.status).toBe(400);
    r = await post({ action: "save", projectId: "p-a", id: "lib-doc", version: 2, input: { kind: "document", title: "分镜脚本", location: "docs/new.md", ref: { kind: "vault", id: "doc-9" } } });
    expect(r.status).toBe(400);
    expect(r.payload.error.message).toContain("最新位置");
    r = await post({ action: "save", projectId: "p-a", id: "lib-pending", version: 1, input: { kind: "artifact", title: "现场花絮照片", location: "C:\\\\photos\\\\bts.jpg" } });
    expect(r.status).toBe(400);
    r = await post({ action: "save", projectId: "p-a", id: "lib-cred", version: 3, input: { kind: "credential", title: "图床发布凭据" } });
    expect(r.status).toBe(400);
    r = await post({ action: "link", projectId: "p-a", id: "cred-global", version: 4, shared: false });
    expect(r.status).toBe(200);
    r = await post({ action: "link", projectId: "p-a", id: "cred-global", version: 4, shared: false });
    expect(r.status).toBe(400);
  });
});
describe("S1 现场 · H-03 项目治理完整能力（复用 KrLifecycleActions + 提案审批 + adopt-legacy）", () => {
  it("提议 → 待认可提案 → 采纳生成关键成果；不采纳则拒绝且不生效", async () => {
    await openSettings();
    openSettingsSubpage("governance");
    const gov = (): HTMLElement => document.getElementById("field-settings-governance")!;
    expect(await within(gov()).findByText("目前没有待你认可的关键成果提案。")).toBeTruthy();

    fireEvent.click(within(gov()).getByRole("button", { name: "提议关键成果" }));
    let dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("关键成果标题"), { target: { value: "片尾曲授权确认" } });
    fireEvent.change(within(dialog).getByLabelText("交付什么"), { target: { value: "一份可公开播放的授权书" } });
    fireEvent.change(within(dialog).getByLabelText("最终看到什么"), { target: { value: "片尾字幕中标注已授权" } });
    fireEvent.change(within(dialog).getByLabelText("验收标准"), { target: { value: "授权书可核验且覆盖正片" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "提交提议" }));
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/projects/ka/key-result-proposals")).toHaveLength(1));
    const body = backend.callsTo("POST", "/superfish/api/projects/ka/key-result-proposals")[0]!.body;
    expect(body).toMatchObject({
      title: "片尾曲授权确认", deliverable: "一份可公开播放的授权书",
      visibleOutcome: "片尾字幕中标注已授权", acceptance: "授权书可核验且覆盖正片",
    });
    expect(body.requiredKinds).toEqual(["link", "path"]);
    expect(await within(dialog).findByText("已提交提议，待你确认后生效")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const proposal = backend.spaces[0].krProposals.find((p: any) => p.title === "片尾曲授权确认");
    expect(proposal).toBeTruthy();
    const approveBtn = await waitFor(() => {
      const el = document.getElementById(`field-kr-proposal-approve-${proposal.proposalId}`);
      expect(el).toBeTruthy();
      return el!;
    });
    fireEvent.click(approveBtn);
    await waitFor(() => expect(backend.calls.some((c) => c.method === "POST" && c.path === `/superfish/api/projects/ka/key-result-proposals/${proposal.proposalId}/approve`)).toBe(true));
    await waitFor(() => expect(backend.spaces[0].keyResults.some((k: any) => k.title === "片尾曲授权确认")).toBe(true));
    await waitFor(() => expect(within(gov()).getByText("目前没有待你认可的关键成果提案。")).toBeTruthy());
    expect(within(gov()).getByText("片尾曲授权确认")).toBeTruthy();

    // 第二个提案：不采纳 → 拒绝且不生成关键成果
    fireEvent.click(within(gov()).getByRole("button", { name: "提议关键成果" }));
    dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("关键成果标题"), { target: { value: "会被拒绝的提案" } });
    fireEvent.change(within(dialog).getByLabelText("交付什么"), { target: { value: "一份说明" } });
    fireEvent.change(within(dialog).getByLabelText("最终看到什么"), { target: { value: "说明归档" } });
    fireEvent.change(within(dialog).getByLabelText("验收标准"), { target: { value: "说明齐全" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "提交提议" }));
    await waitFor(() => expect(backend.spaces[0].krProposals.some((p: any) => p.title === "会被拒绝的提案")).toBe(true));
    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const rejected = backend.spaces[0].krProposals.find((p: any) => p.title === "会被拒绝的提案");
    const rejectBtn = await waitFor(() => {
      const el = document.getElementById(`field-kr-proposal-reject-${rejected.proposalId}`);
      expect(el).toBeTruthy();
      return el!;
    });
    fireEvent.click(rejectBtn);
    await waitFor(() => expect(rejected.status).toBe("rejected"));
    expect(backend.spaces[0].keyResults.some((k: any) => k.title === "会被拒绝的提案")).toBe(false);
    await waitFor(() => expect(within(gov()).queryByText("会被拒绝的提案")).toBeNull());
  });

  it("修订关键成果携带 baseVersion；并发冲突 409 如实报错不覆盖；刷新后用新 baseVersion 重试成功；mock 拒绝禁改字段", async () => {
    await openSettings();
    openSettingsSubpage("governance");
    const gov = (): HTMLElement => document.getElementById("field-settings-governance")!;
    const krCard = (): HTMLElement => document.querySelector<HTMLElement>('[data-kr-id="kr-a1"]')!;
    fireEvent.click(within(krCard()).getByRole("button", { name: "修订" }));
    let dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("关键成果标题"), { target: { value: "主视觉交付（修订）" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存修订" }));
    await waitFor(() => expect(backend.callsTo("PATCH", "/superfish/api/projects/ka/key-results/kr-a1")).toHaveLength(1));
    const first = backend.callsTo("PATCH", "/superfish/api/projects/ka/key-results/kr-a1")[0]!.body;
    expect(first.baseVersion).toBe(1);
    expect(first.edits.title).toBe("主视觉交付（修订）");
    for (const forbidden of ["status", "progressPct", "lifecycle", "achieved"]) {
      expect(Object.prototype.hasOwnProperty.call(first.edits, forbidden)).toBe(false);
    }
    expect(await within(dialog).findByRole("status")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(within(krCard()).getByText("主视觉交付（修订）")).toBeTruthy());

    // 模拟别处并发改动了同一条关键成果：服务端版本前进，页面仍持旧版本
    const serverKr = backend.spaces[0].keyResults.find((k: any) => k.krId === "kr-a1");
    const freshVersion = serverKr.version + 5;
    serverKr.version = freshVersion;
    serverKr.title = "被别人同时修改的标题";
    fireEvent.click(within(krCard()).getByRole("button", { name: "修订" }));
    dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("关键成果标题"), { target: { value: "会被版本冲突拒绝的修订" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存修订" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("关键成果已被更新");
    expect(serverKr.title).toBe("被别人同时修改的标题");
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // 刷新治理区重读服务端版本后用新 baseVersion 重试成功
    fireEvent.click(within(gov()).getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(within(krCard()).getByText("被别人同时修改的标题")).toBeTruthy());
    fireEvent.click(within(krCard()).getByRole("button", { name: "修订" }));
    dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("关键成果标题"), { target: { value: "刷新后的修订" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存修订" }));
    await waitFor(() => expect(backend.callsTo("PATCH", "/superfish/api/projects/ka/key-results/kr-a1")).toHaveLength(3));
    expect(backend.callsTo("PATCH", "/superfish/api/projects/ka/key-results/kr-a1")[2]!.body.baseVersion).toBe(freshVersion);
    await waitFor(() => expect(serverKr.title).toBe("刷新后的修订"));
    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // mock 对齐真后端：PATCH 携带禁改字段真回 400 FIELD_NOT_ALLOWED，过期 baseVersion 真回 409
    const badRes = await backend.fetchMock("/superfish/api/projects/ka/key-results/kr-a1", {
      method: "PATCH", body: JSON.stringify({ baseVersion: serverKr.version, edits: { status: "achieved" } }),
    });
    expect(badRes.status).toBe(400);
    const badPayload = await badRes.json();
    expect(badPayload.error.code).toBe("FIELD_NOT_ALLOWED");
    const staleRes = await backend.fetchMock("/superfish/api/projects/ka/key-results/kr-a1", {
      method: "PATCH", body: JSON.stringify({ baseVersion: 1, edits: { title: "过期写入" } }),
    });
    expect(staleRes.status).toBe(409);
    expect((await staleRes.json()).error.code).toBe("KR_VERSION_CONFLICT");
  });

  it("交付证据真规则：缺必需类型不误判达成；提交链接交付并通过才达成；撤回与重验走真实路由", async () => {
    await openSettings();
    openSettingsSubpage("governance");
    // kr-a2 要求 path + link，当前只有 path 交付 → 通过它绝不能误判达成
    fireEvent.click(document.getElementById("field-kr-deliveries-kr-a2")!);
    expect(await screen.findByText("文件交付 · 待验收")).toBeTruthy();
    fireEvent.click(document.getElementById("field-kr-delivery-accept-kr-del-2")!);
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/projects/ka/key-results/kr-a2/deliveries/kr-del-2/accept")).toHaveLength(1));
    await waitFor(() => expect(fieldFeedbackText()).toContain("还缺 链接 类型的证据"));
    expect(fieldFeedbackText()).not.toContain("已达成");
    expect(backend.spaces[0].keyResults.find((k: any) => k.krId === "kr-a2").lifecycle).toBe("pending_acceptance");
    expect(screen.getByTestId("field-kr-lifecycle-kr-a2").textContent).toBe("待验收");

    // 用复用组件 KrSubmitDeliveryButton 补交 link 交付证据
    const krA2 = (): HTMLElement => document.querySelector<HTMLElement>('[data-kr-id="kr-a2"]')!;
    fireEvent.click(within(krA2()).getByRole("button", { name: "提交交付" }));
    let dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("交付类型"), { target: { value: "link" } });
    expect((within(dialog).getByLabelText("交付目标") as HTMLInputElement).placeholder).toContain("https://");
    fireEvent.change(within(dialog).getByLabelText("交付目标"), { target: { value: "https://example.com/poster" } });
    fireEvent.change(within(dialog).getByLabelText("交付备注"), { target: { value: "公开发布链接" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "提交交付" }));
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/projects/ka/key-results/kr-a2/deliveries")).toHaveLength(1));
    expect(backend.callsTo("POST", "/superfish/api/projects/ka/key-results/kr-a2/deliveries")[0]!.body).toEqual({
      kind: "link", target: "https://example.com/poster", note: "公开发布链接",
    });
    expect(await within(dialog).findByRole("status")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const newDelivery = backend.spaces[0].krDeliveries.find((d: any) => d.krId === "kr-a2" && d.kind === "link");
    expect(newDelivery).toBeTruthy();
    const acceptNew = await waitFor(() => {
      const el = document.getElementById(`field-kr-delivery-accept-${newDelivery.deliveryId}`);
      expect(el).toBeTruthy();
      return el!;
    });
    fireEvent.click(acceptNew);
    await waitFor(() => expect(backend.callsTo("POST", `/superfish/api/projects/ka/key-results/kr-a2/deliveries/${newDelivery.deliveryId}/accept`)).toHaveLength(1));
    await waitFor(() => expect(fieldFeedbackText()).toContain("已达成"));
    await waitFor(() => expect(screen.getByTestId("field-kr-lifecycle-kr-a2").textContent).toBe("已达成"));
    expect(backend.spaces[0].keyResults.find((k: any) => k.krId === "kr-a2").lifecycle).toBe("achieved");

    // 撤回 + 重验（kr-a1 的待验收交付）
    fireEvent.click(document.getElementById("field-kr-deliveries-kr-a1")!);
    const withdrawBtn = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-kr-deliveries="kr-a1"] [data-sf-cap="delivery.withdraw"]');
      expect(el).toBeTruthy();
      return el!;
    });
    fireEvent.click(withdrawBtn);
    expect(await screen.findByText("确认撤回该次交付？")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "确认撤回" }));
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/projects/ka/key-results/kr-a1/deliveries/kr-del-1/withdraw")).toHaveLength(1));
    await waitFor(() => expect(backend.spaces[0].krDeliveries.find((d: any) => d.deliveryId === "kr-del-1").lifecycle).toBe("withdrawn"));
    const reverifyBtn = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-kr-deliveries="kr-a1"] [data-sf-cap="delivery.reverify"]');
      expect(el).toBeTruthy();
      return el!;
    });
    fireEvent.click(reverifyBtn);
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/projects/ka/key-results/kr-a1/deliveries/kr-del-1/reverify")).toHaveLength(1));
    expect(backend.spaces[0].krDeliveries.find((d: any) => d.deliveryId === "kr-del-1").lifecycle).toBe("withdrawn");
  });

  it("adopt-legacy：历史未评审关键成果经真实认可接口转为进行中", async () => {
    await openSettings();
    openSettingsSubpage("governance");
    expect(screen.getByTestId("field-kr-lifecycle-kr-a3").textContent).toBe("历史目标未评审");
    fireEvent.click(document.getElementById("field-kr-adopt-legacy-kr-a3")!);
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/projects/ka/key-results/kr-a3/adopt-legacy")).toHaveLength(1));
    const body = backend.callsTo("POST", "/superfish/api/projects/ka/key-results/kr-a3/adopt-legacy")[0]!.body;
    expect(body.title).toBe("历史遗留关键成果");
    expect(body.acceptance).toBe("交付可直接用于首页的主视觉");
    await waitFor(() => expect(screen.getByTestId("field-kr-lifecycle-kr-a3").textContent).toBe("进行中"));
    expect(document.getElementById("field-kr-adopt-legacy-kr-a3")).toBeNull();
    expect(backend.spaces[0].keyResults.find((k: any) => k.krId === "kr-a3").lifecycle).toBe("active");
  });

  it("KR 治理失败不假成功：交付通过 500 显示后端原文且原状态不变", async () => {
    await openSettings();
    openSettingsSubpage("governance");
    backend.flags.failKrAction = "accept";
    fireEvent.click(document.getElementById("field-kr-deliveries-kr-a1")!);
    const acceptBtn = await waitFor(() => {
      const el = document.getElementById("field-kr-delivery-accept-kr-del-1");
      expect(el).toBeTruthy();
      return el!;
    });
    fireEvent.click(acceptBtn);
    const err = await screen.findByTestId("field-governance-error");
    expect(err.getAttribute("role")).toBe("alert");
    expect(err.textContent).toContain("关键成果操作暂时失败");
    expect(backend.spaces[0].krDeliveries.find((d: any) => d.deliveryId === "kr-del-1").lifecycle).toBe("submitted");
    expect(screen.getByTestId("field-kr-lifecycle-kr-a1").textContent).toBe("待验收");
    backend.flags.failKrAction = "";
  });
});
describe("S1 现场 · M-08 目标提案审批与目标讨论", () => {
  it("目标提案：待决计数来自真实 detail；采纳后服务端目标更新并回显，不采纳保留原目标", async () => {
    await openSettings();
    const goalBlock = (): HTMLElement => document.getElementById("field-settings-goal")!;
    expect(await within(goalBlock()).findByText("补充预告片目标")).toBeTruthy();
    expect(screen.getByTestId("field-goal-pending-count").textContent).toContain("待你决定 2 项");
    expect(backend.calls.some((c) => c.method === "GET" && c.path === "/superfish/api/projects/ka/roster")).toBe(true);

    // R2 fix: the card must read the real backend fields (proposedContent / createdAt / proposedById),
    // and the mock fixture must carry only those real names — no mock-only content/proposedAt/note/senderName.
    const firstProposal = backend.spaces[0].goalProposals[0];
    expect(firstProposal.proposedContent).toBe("完成第三集主视觉与 30 秒预告片，并完成一次公开发布。");
    expect("content" in firstProposal).toBe(false);
    expect("proposedAt" in firstProposal).toBe(false);
    expect("proposedBy" in firstProposal).toBe(false);
    expect("note" in firstProposal).toBe(false);
    const gp1 = document.querySelector<HTMLElement>('[data-goal-proposal="gp-1"]')!;
    expect(within(gp1).getByTestId("field-goal-proposal-content-gp-1").textContent).toBe(
      "完成第三集主视觉与 30 秒预告片，并完成一次公开发布。",
    );
    expect(gp1.textContent).toContain("提议理由：来自推进组的目标建议");
    expect(gp1.textContent).toContain("bot:planner");
    const expectedCreatedAt = new Date("2026-12-30T06:00:00.000Z").toLocaleString("zh-CN", {
      month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    });
    expect(gp1.textContent).toContain(expectedCreatedAt);
    expect(gp1.textContent).not.toContain("时间未记录");
    expect(gp1.textContent).not.toContain("提案没有填写内容");
    const gp2 = document.querySelector<HTMLElement>('[data-goal-proposal="gp-2"]')!;
    expect(within(gp2).getByTestId("field-goal-proposal-content-gp-2").textContent).toBe("把所有成果提前到本周五前完成。");
    expect(within(goalBlock()).queryByText("提案没有填写内容")).toBeNull();

    fireEvent.click(document.getElementById("field-goal-proposal-approve-gp-1")!);
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/projects/ka/goal-proposals/gp-1/approve")).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId("field-goal-content").textContent).toContain("完成第三集主视觉与 30 秒预告片"));
    expect(backend.spaces[0].goal).toBe("完成第三集主视觉与 30 秒预告片，并完成一次公开发布。");
    await waitFor(() => expect(within(goalBlock()).queryByText("补充预告片目标")).toBeNull());
    await waitFor(() => expect(screen.getByTestId("field-goal-pending-count").textContent).toContain("待你决定 1 项"));

    const beforeGoal = backend.spaces[0].goal;
    fireEvent.click(document.getElementById("field-goal-proposal-reject-gp-2")!);
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/projects/ka/goal-proposals/gp-2/reject")).toHaveLength(1));
    await waitFor(() => expect(within(goalBlock()).queryByText("把交付日期提前")).toBeNull());
    expect(backend.spaces[0].goal).toBe(beforeGoal);
    expect(screen.getByTestId("field-goal-content").textContent).toContain("完成第三集主视觉与 30 秒预告片");
    expect(within(goalBlock()).getByText("目前没有待你决定的目标修改提案。")).toBeTruthy();
    await waitFor(() => expect(screen.queryByTestId("field-goal-pending-count")).toBeNull());
  });

  it("目标讨论：展示真实推进组记录；发送问题 POST steering/post 并刷新；失败 role=alert 保留输入", async () => {
    await openSettings();
    const block = document.getElementById("field-settings-goal")!;
    expect(await within(block).findByText(/预告片的长度大概多少/)).toBeTruthy();
    const fixtureMsg = backend.spaces[0].steeringMessages[0];
    expect(fixtureMsg.botName).toBe("策划伙伴");
    expect(fixtureMsg.actor).toBe("bot:planner");
    expect("senderName" in fixtureMsg).toBe(false);
    const firstFeed = within(block).getAllByText("策划伙伴")[0]!.closest(".sf-field-feed-card") as HTMLElement;
    expect(firstFeed.querySelector(".sf-field-feed-label")?.textContent).toBe("策划伙伴");
    expect(firstFeed.textContent).not.toContain("senderName");
    fireEvent.change(within(block).getByLabelText("目标讨论问题"), { target: { value: "预告片控制在 30 秒内可以吗？" } });
    fireEvent.click(document.getElementById("field-goal-question-send")!);
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/projects/ka/steering/post")).toHaveLength(1));
    const body = backend.callsTo("POST", "/superfish/api/projects/ka/steering/post")[0]!.body;
    expect(body.refs).toEqual(["project-goal"]);
    expect(body.body).toContain("【项目目标讨论】");
    expect(body.body).toContain("我的问题：预告片控制在 30 秒内可以吗？");
    await waitFor(() => expect(fieldFeedbackText()).toContain("已记录到推进组讨论"));
    await waitFor(() => expect(within(block).getByText(/预告片控制在 30 秒内可以吗？/)).toBeTruthy());
    expect((within(block).getByLabelText("目标讨论问题") as HTMLInputElement).value).toBe("");
    // the freshly posted human message has botName: null and actor: "owner" → label falls back to actor
    const postedCard = within(block).getByText(/预告片控制在 30 秒内可以吗？/).closest(".sf-field-feed-card") as HTMLElement;
    expect(postedCard.querySelector(".sf-field-feed-label")?.textContent).toBe("owner");
    const postedMsg = backend.spaces[0].steeringMessages[backend.spaces[0].steeringMessages.length - 1];
    expect(postedMsg.botName).toBeNull();
    expect(postedMsg.actor).toBe("owner");
    expect("senderName" in postedMsg).toBe(false);

    backend.flags.failGoalPost = true;
    fireEvent.change(within(block).getByLabelText("目标讨论问题"), { target: { value: "这一条会发送失败" } });
    fireEvent.click(document.getElementById("field-goal-question-send")!);
    const err = await screen.findByTestId("field-goal-post-error");
    expect(err.getAttribute("role")).toBe("alert");
    expect(err.textContent).toContain("推进组发言暂时失败");
    expect((within(block).getByLabelText("目标讨论问题") as HTMLInputElement).value).toBe("这一条会发送失败");
    expect(backend.callsTo("POST", "/superfish/api/projects/ka/steering/post")).toHaveLength(2);
  });

  it("目标提案处理失败：role=alert 显示后端原文，提案保留、目标不变", async () => {
    backend.flags.failGoalDecision = true;
    await openSettings();
    const block = document.getElementById("field-settings-goal")!;
    await within(block).findByText("补充预告片目标");
    fireEvent.click(document.getElementById("field-goal-proposal-approve-gp-1")!);
    const err = await screen.findByTestId("field-goal-decision-error");
    expect(err.getAttribute("role")).toBe("alert");
    expect(err.textContent).toContain("目标提案处理暂时失败");
    expect(backend.spaces[0].goal).toBe("完成第三集短片的主视觉与海报");
    expect(within(block).getByText("补充预告片目标")).toBeTruthy();
    expect(document.getElementById("field-goal-proposal-approve-gp-1")).toBeTruthy();
  });
});
describe("S1 现场 · M-04 内部离开守卫与单层确认", () => {
  it("有草稿时切镜头先弹单层确认：委托弹窗先让位；继续编辑保留草稿；保留草稿并离开后切回草稿仍在", async () => {
    await openSpaceA();
    render(<FieldSpacePage />);
    await screen.findByRole("heading", { level: 2, name: "晨光短片主视觉" });

    fireEvent.change(screen.getByLabelText("修改想法"), { target: { value: "先留一句草稿" } });
    fireEvent.click(document.getElementById("field-open-commission")!);
    const commission = await screen.findByRole("dialog");
    fireEvent.change(within(commission).getByLabelText("交付要求与验收约定"), { target: { value: "委托草稿还没发" } });

    fireEvent.click(document.getElementById("field-tab-files")!);
    const dialogs = await screen.findAllByRole("dialog");
    // L-03: never two SfDialogs on screen at once — the commission dialog gave way to the confirm.
    expect(dialogs).toHaveLength(1);
    const dlg = dialogs[0]!;
    expect(within(dlg).getByText("还有没提交的草稿")).toBeTruthy();
    expect(within(dlg).queryByRole("button", { name: "保存并离开" })).toBeNull();
    expect(document.getElementById("field-tab-active")?.getAttribute("aria-selected")).toBe("true");

    fireEvent.click(within(dlg).getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((screen.getByLabelText("修改想法") as HTMLTextAreaElement).value).toBe("先留一句草稿");

    // second attempt: keep drafts and move to 项目资料
    fireEvent.click(document.getElementById("field-tab-files")!);
    const dlg2 = await screen.findByRole("dialog");
    fireEvent.click(within(dlg2).getByRole("button", { name: "保留草稿并离开" }));
    await screen.findByRole("heading", { level: 2, name: "项目资料" });
    expect(document.getElementById("field-tab-files")?.getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("dialog")).toBeNull();

    // leaving 项目资料 back to 正在推进 also asks (drafts are still unsaved); keep them again
    fireEvent.click(document.getElementById("field-tab-active")!);
    const dlg3 = await screen.findByRole("dialog");
    fireEvent.click(within(dlg3).getByRole("button", { name: "保留草稿并离开" }));
    await screen.findByRole("heading", { level: 2, name: "晨光短片主视觉" });
    expect((screen.getByLabelText("修改想法") as HTMLTextAreaElement).value).toBe("先留一句草稿");
    fireEvent.click(document.getElementById("field-open-commission")!);
    const restored = await screen.findByRole("dialog");
    expect((within(restored).getByLabelText("交付要求与验收约定") as HTMLTextAreaElement).value).toBe("委托草稿还没发");
  });

  it("内部切镜头可选「保存并离开」：真实保存目标与参数后才切走，失败留原地报错不丢草稿", async () => {
    await openSettings();
    fireEvent.click(document.getElementById("field-goal-edit-btn")!);
    fireEvent.change(await screen.findByLabelText("编辑目标文档"), { target: { value: "改完先保存再切镜头" } });
    // 真子页：参数在「项目状态与参数」子页编辑；右侧只渲染当前子页（目标文档先卸载，草稿留在页面级 localMap）。
    openSettingsSubpage("params");
    fireEvent.click(screen.getByRole("button", { name: "自动催收轮数" }));
    fireEvent.click(await screen.findByRole("option", { name: "4 轮" }));
    await waitFor(() => expect(screen.getByText("参数有未保存的修改")).toBeTruthy());
    expect(document.getElementById("field-settings-goal")).toBeNull();

    fireEvent.click(document.getElementById("field-tab-works")!);
    const dlg = await screen.findByRole("dialog");
    expect(within(dlg).getByText("还有没提交的草稿")).toBeTruthy();
    expect(document.getElementById("field-tab-settings")?.getAttribute("aria-selected")).toBe("true");

    backend.flags.failGoal = true;
    fireEvent.click(within(dlg).getByRole("button", { name: "保存并离开" }));
    const err = await within(dlg).findByTestId("field-leave-error");
    expect(err.getAttribute("role")).toBe("alert");
    expect(err.textContent).toContain("目标保存暂时失败");
    expect(document.getElementById("field-tab-settings")?.getAttribute("aria-selected")).toBe("true");
    // 切回目标文档子页：草稿一字未丢（页面级 localMap 持有，不随子页卸载）。
    openSettingsSubpage("goal");
    expect((screen.getByLabelText("编辑目标文档") as HTMLTextAreaElement).value).toBe("改完先保存再切镜头");
    expect(backend.spaces[0].goal).toBe("完成第三集短片的主视觉与海报");
    expect(backend.callsTo("PUT", "/superfish/api/n1/projects/p-a/settings")).toHaveLength(0);

    backend.flags.failGoal = false;
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "保存并离开" }));
    await waitFor(() => expect(backend.callsTo("PUT", "/superfish/api/n1/projects/p-a/goal").length).toBe(2));
    await waitFor(() => expect(backend.callsTo("PUT", "/superfish/api/n1/projects/p-a/settings")).toHaveLength(1));
    expect(backend.callsTo("PUT", "/superfish/api/n1/projects/p-a/goal")[1]!.body).toEqual({ content: "改完先保存再切镜头" });
    expect(backend.callsTo("PUT", "/superfish/api/n1/projects/p-a/settings")[0]!.body).toEqual({ managerSessionUid: "s-a-pm", maxNudgeRounds: 4 });
    await screen.findByRole("heading", { level: 2, name: "本现场全部作品" });
    expect(document.getElementById("field-tab-works")?.getAttribute("aria-selected")).toBe("true");
    expect(backend.spaces[0].goal).toBe("改完先保存再切镜头");
    expect(backend.spaces[0].settings.maxNudgeRounds).toBe(4);

    // back to settings: saved drafts are cleared, no prompt, server values shown
    fireEvent.click(document.getElementById("field-tab-settings")!);
    await screen.findByTestId("field-goal-content");
    expect(screen.getByTestId("field-goal-content").textContent).toContain("改完先保存再切镜头");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("资料编辑草稿也受守卫保护：确认弹窗打开时编辑弹窗暂藏，继续编辑后草稿原样回到弹窗", async () => {
    const container = await openFiles();
    fireEvent.click(container.querySelector('[data-item-id="lib-doc"]')!);
    const panel = await screen.findByRole("region", { name: "分镜脚本" });
    fireEvent.click(within(panel).getByRole("button", { name: "编辑资料" }));
    const editor = await screen.findByRole("dialog");
    fireEvent.change(within(editor).getByLabelText("资料标题"), { target: { value: "分镜脚本（未保存草稿）" } });

    fireEvent.click(document.getElementById("field-tab-active")!);
    const dialogs = await screen.findAllByRole("dialog");
    expect(dialogs).toHaveLength(1);
    const confirm = dialogs[0]!;
    expect(within(confirm).getByText("还有没提交的草稿")).toBeTruthy();
    expect(within(confirm).queryByRole("button", { name: "保存并离开" })).toBeNull();
    expect(document.getElementById("field-tab-files")?.getAttribute("aria-selected")).toBe("true");

    fireEvent.click(within(confirm).getByRole("button", { name: "继续编辑" }));
    const editorAgain = await screen.findByRole("dialog");
    expect((within(editorAgain).getByLabelText("资料标题") as HTMLInputElement).value).toBe("分镜脚本（未保存草稿）");

    fireEvent.click(document.getElementById("field-tab-active")!);
    const dialogs2 = await screen.findAllByRole("dialog");
    expect(dialogs2).toHaveLength(1);
    expect(within(dialogs2[0]!).getByText("还有没提交的草稿")).toBeTruthy();
    fireEvent.click(within(dialogs2[0]!).getByRole("button", { name: "保留草稿并离开" }));
    await screen.findByRole("heading", { level: 2, name: "晨光短片主视觉" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("外部离开：保存并离开先真实落库再放行；深链遇脏草稿先确认，取消不消费 seq、新 seq 仍弹出并生效", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    let guard: ((proceed: () => void, reason?: string) => void) | null = null;
    const registerLeaveGuard = (g: (proceed: () => void, reason?: string) => void): (() => void) => {
      guard = g;
      return vi.fn();
    };
    const handled: number[] = [];
    const onHandled = (s: number): void => {
      handled.push(s);
    };
    const { rerender } = render(
      <FieldSpacePage registerLeaveGuard={registerLeaveGuard} navTarget={null} onNavTargetHandled={onHandled} />,
    );
    await screen.findByRole("heading", { level: 2, name: "晨光短片主视觉" });
    fireEvent.click(document.getElementById("field-tab-settings")!);
    await screen.findByRole("heading", { level: 2, name: "目标文档" });
    fireEvent.click(document.getElementById("field-goal-edit-btn")!);
    fireEvent.change(await screen.findByLabelText("编辑目标文档"), { target: { value: "离页前保存的目标" } });

    const proceed = vi.fn();
    guard!(proceed, "去别处前确认");
    const dlg = await screen.findByRole("dialog");
    expect(within(dlg).getByRole("button", { name: "保存并离开" })).toBeTruthy();
    fireEvent.click(within(dlg).getByRole("button", { name: "保存并离开" }));
    await waitFor(() => expect(proceed).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(backend.spaces[0].goal).toBe("离页前保存的目标");
    expect(backend.callsTo("PUT", "/superfish/api/n1/projects/p-a/goal").at(-1)!.body).toEqual({ content: "离页前保存的目标" });

    // fresh draft for deep-link confirmation
    fireEvent.click(document.getElementById("field-goal-edit-btn")!);
    fireEvent.change(await screen.findByLabelText("编辑目标文档"), { target: { value: "还有一条草稿" } });
    rerender(
      <FieldSpacePage registerLeaveGuard={registerLeaveGuard} navTarget={{ key: "p-a", view: "materials", seq: 1 }} onNavTargetHandled={onHandled} />,
    );
    const navDlg = await screen.findByRole("dialog");
    expect(within(navDlg).getByText("正在按链接切换到指定的作品或关键成果。")).toBeTruthy();
    expect(document.getElementById("field-tab-settings")?.getAttribute("aria-selected")).toBe("true");
    expect(handled).not.toContain(1);

    // cancel: stays here, draft intact, seq not confirmed/handled
    fireEvent.click(within(navDlg).getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((screen.getByLabelText("编辑目标文档") as HTMLTextAreaElement).value).toBe("还有一条草稿");
    expect(handled).not.toContain(1);

    // same seq does not re-prompt
    rerender(
      <FieldSpacePage registerLeaveGuard={registerLeaveGuard} navTarget={{ key: "p-a", view: "materials", seq: 1 }} onNavTargetHandled={onHandled} />,
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.getElementById("field-tab-settings")?.getAttribute("aria-selected")).toBe("true");

    // a NEW seq responds again; keeping drafts applies the target without saving or discarding them
    rerender(
      <FieldSpacePage registerLeaveGuard={registerLeaveGuard} navTarget={{ key: "p-a", view: "materials", seq: 2 }} onNavTargetHandled={onHandled} />,
    );
    const navDlg2 = await screen.findByRole("dialog");
    fireEvent.click(within(navDlg2).getByRole("button", { name: "保留草稿并离开" }));
    await screen.findByRole("heading", { level: 2, name: "项目资料" });
    expect(document.getElementById("field-tab-files")?.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(handled).toContain(2));
    expect(backend.spaces[0].goal).toBe("离页前保存的目标");
    // draft still alive when returning to settings (the return trip prompts again; keep it)
    fireEvent.click(document.getElementById("field-tab-settings")!);
    const backDlg = await screen.findByRole("dialog");
    fireEvent.click(within(backDlg).getByRole("button", { name: "保留草稿并离开" }));
    await screen.findByRole("heading", { level: 2, name: "目标文档" });
    expect((screen.getByLabelText("编辑目标文档") as HTMLTextAreaElement).value).toBe("还有一条草稿");
  });
});

describe("S1 现场 · R2 小修回归（凭据授权全不选计脏 / 内联会话编辑取消收起）", () => {
  it("凭据授权：取消勾选成空数组 [] 与真实已保存名单不同 → 切镜头弹未保存守卫；勾回原名单后不再计脏", async () => {
    const container = await openFiles();
    fireEvent.click(container.querySelector('[data-item-id="lib-cred"]')!);
    const credPanel = await screen.findByRole("region", { name: "图床发布凭据" });
    // Real save first so the server-side readers list becomes non-empty (s-a-work).
    fireEvent.click(within(credPanel).getByRole("button", { name: "画面组 · 视觉伙伴" }));
    fireEvent.click(within(credPanel).getByRole("button", { name: "保存授权" }));
    await waitFor(() => expect(within(credPanel).getByText(/已授权给：画面组 · 视觉伙伴/)).toBeTruthy());
    // Saved baseline is now seeded into the checkboxes and the draft entry was cleared.
    await waitFor(() =>
      expect(within(credPanel).getByRole("button", { name: "画面组 · 视觉伙伴" }).getAttribute("aria-pressed")).toBe("true"),
    );
    // Uncheck everyone → explicit [] draft, different from the saved non-empty list.
    fireEvent.click(within(credPanel).getByRole("button", { name: "画面组 · 视觉伙伴" }));
    expect(within(credPanel).getByRole("button", { name: "画面组 · 视觉伙伴" }).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(document.getElementById("field-tab-active")!);
    const dlg = await screen.findByRole("dialog");
    expect(within(dlg).getByText("还有没提交的草稿")).toBeTruthy();
    expect(document.getElementById("field-tab-files")?.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(within(dlg).getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Re-check the saved reader → selection equals baseline again, key is cleared, navigation is free.
    const panelAgain = screen.getByRole("region", { name: "图床发布凭据" });
    fireEvent.click(within(panelAgain).getByRole("button", { name: "画面组 · 视觉伙伴" }));
    expect(within(panelAgain).getByRole("button", { name: "画面组 · 视觉伙伴" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(document.getElementById("field-tab-active")!);
    await screen.findByRole("heading", { level: 2, name: "晨光短片主视觉" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("会话归属内联编辑：「取消」真正收起复用面板且零写入请求；「打开会话设置」可重新展开", async () => {
    await openSettings();
    openSettingsSubpage("sessions");
    const panel = await screen.findByTestId("field-sessions-panel");
    expect(await within(panel).findByRole("button", { name: "保存会话设置" })).toBeTruthy();
    await waitFor(() => expect(backend.callsTo("GET", "/superfish/api/n1/executor-catalog").length).toBeGreaterThanOrEqual(1));
    const before = backend.calls.length;
    fireEvent.click(within(panel).getByRole("button", { name: "取消" }));
    const collapsed = await screen.findByTestId("field-sessions-collapsed");
    expect(screen.queryByTestId("field-sessions-panel")).toBeNull();
    expect(within(collapsed).getByRole("heading", { level: 2, name: "会话归属" })).toBeTruthy();
    expect(within(collapsed).getByRole("button", { name: "打开会话设置" })).toBeTruthy();
    // no request of any kind was fired by closing
    expect(backend.calls.length).toBe(before);
    expect(backend.calls.slice(before).filter((c) => c.method !== "GET")).toHaveLength(0);
    // reopen brings the real reused panel (and its inline editor) back
    fireEvent.click(screen.getByTestId("field-sessions-reopen"));
    const reopened = await screen.findByTestId("field-sessions-panel");
    expect(await within(reopened).findByRole("button", { name: "保存会话设置" })).toBeTruthy();
    expect(screen.queryByTestId("field-sessions-collapsed")).toBeNull();
  });
});
