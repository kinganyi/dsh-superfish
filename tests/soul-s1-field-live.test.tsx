// @vitest-environment jsdom
/**
 * S1 「现场」真实数据接通回归（`tests/soul-s1-field-live.test.tsx`）。
 *
 * 直接渲染真实 `FieldSpacePage`（绝不用替身组件），fetch 替身只模拟已核实的真实路由，
 * 关键覆盖：四原名镜头签 / 15px 底线 / 无禁词；Q4 直达上次空间 + 跨空间草稿隔离；
 * 真实成果渲染与空态；收下这一版（成功 / 500 失败不假成功）；提出成果需求（真实
 * POST + 诚实投递提示 + 未绑定/失败草稿保留）；navTarget 深链落点与 seq 去重。
 */
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FieldSpacePage } from "../src/client/field/index.ts";
import { FIELD_SCENE_TABS } from "../src/client/field/fieldModel.ts";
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

async function findStageTitle(name = "晨光短片主视觉"): Promise<HTMLElement> {
  return screen.findByRole("heading", { level: 2, name });
}

/** 现场临时消息已迁到共享 Feedback 独立浮层（portal 到本页 FeedbackLayer）。 */
function fieldFeedbackText(): string {
  return document.querySelector<HTMLElement>(".sf-field-root .sf-feedback")?.textContent ?? "";
}

/** 左上角标题下拉是唯一空间入口：先点标题，再点下拉里的空间项（外置胶囊行已撤销）。 */
async function switchSpaceViaTitle(id: string): Promise<void> {
  fireEvent.click(document.getElementById("field-space-title-btn")!);
  const option = await waitFor(() => {
    const el = document.getElementById(`field-space-chip-${id}`);
    if (!el) throw new Error(`space option ${id} not rendered yet`);
    return el;
  });
  fireEvent.click(option);
}

describe("S1 现场 · 四原名镜头签与基础规范", () => {
  it("四枚镜头签严格是 正在推进 / 全部作品 / 项目资料 / 项目设置；无禁词、无小字号、无 <small>", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const { container } = render(<FieldSpacePage />);
    await findStageTitle();

    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(4);
    // 四枚镜头签的 textContent 逐字等于原名，不带任何数字徽标/后缀。
    expect(tabs.map((t) => t.textContent)).toEqual(["正在推进", "全部作品", "项目资料", "项目设置"]);
    expect(tabs.map((t) => t.id)).toEqual(["field-tab-active", "field-tab-works", "field-tab-files", "field-tab-settings"]);
    for (const tab of tabs) expect(tab.textContent || "").not.toMatch(/\d/);
    expect(FIELD_SCENE_TABS.map((t) => t.label)).toEqual(["正在推进", "全部作品", "项目资料", "项目设置"]);
    // 计数只放在镜头带右侧的辅助信息里，不塞进 tab 文字。
    expect(screen.getByTestId("field-lens-meta").textContent).toContain("待你审片 1");
    expect(document.getElementById("field-tab-active")?.getAttribute("aria-selected")).toBe("true");

    const text = container.textContent || "";
    for (const bad of ["工作线", "现场配置", "您", "海光诗集", "让窗户再开大一点", "10:24"]) {
      expect(text).not.toContain(bad);
    }
    expect(container.querySelectorAll("small").length).toBe(0);

    for (const el of Array.from(container.querySelectorAll<HTMLElement>("[style]"))) {
      const fs = el.style.fontSize;
      if (fs) expect(parseFloat(fs)).toBeGreaterThanOrEqual(15);
    }
    // Every font-size declaration in the page's own stylesheet stays >= 15px.
    const sizes = Array.from(FIELD_CSS.matchAll(/font-size:\s*([0-9.]+)px/g)).map((m) => Number(m[1]));
    expect(sizes.length).toBeGreaterThan(10);
    for (const size of sizes) expect(size).toBeGreaterThanOrEqual(15);
    expect(FIELD_CSS).not.toMatch(/color-mix\s*\(/i);
  });

  it("场外初次进入（没有现场）：显示「创建第一个现场」真实新建表单，空名称本地拦截", async () => {
    backend.spaces.splice(0, backend.spaces.length);
    render(<FieldSpacePage />);
    await screen.findByText("从一句话，做出第一件作品");
    const submit = document.getElementById("field-firstrun-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("现场名字"), { target: { value: "新开的现场" } });
    fireEvent.change(screen.getByLabelText("初始目标（可选）"), { target: { value: "先把方向定下来" } });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/n1/projects").length).toBe(1));
    expect(backend.callsTo("POST", "/superfish/api/n1/projects")[0]!.body).toEqual({ name: "新开的现场", goal: "先把方向定下来" });
    await screen.findByTestId("field-project-title");
    await waitFor(() => expect(screen.getByTestId("field-project-title").textContent).toBe("新开的现场"));
    expect(window.sessionStorage.getItem(LAST_SPACE_KEY)).not.toBeNull();
  });
});

describe("S1 现场 · Q4 直达上次空间与跨空间草稿隔离", () => {
  it("落在上次空间 B，不发空间 A 的项目详情请求；切到 A 再切回，镜头签 / 选中版本 / 草稿 / 目标草稿都原样保留", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-b");
    const { container } = render(<FieldSpacePage />);
    await screen.findByTestId("field-project-title");
    await waitFor(() => expect(screen.getByTestId("field-project-title").textContent).toBe("夜航海报"));
    await screen.findByRole("heading", { level: 2, name: "夜航海报初稿" });

    // Never fetched space A's detail or outcomes before landing on B.
    const leaked = backend.calls.filter(
      (c) => c.path.includes("/p-a") || c.path.endsWith("/projects/ka") || c.path.endsWith("/n1/projects/ka"),
    );
    expect(leaked).toEqual([]);

    // In B: switch version V2 -> V1 and type a note draft.
    const v1 = container.querySelector<HTMLButtonElement>('[data-version-id="d-b1"]');
    expect(v1).toBeTruthy();
    fireEvent.click(v1!);
    await waitFor(() => expect(container.querySelector('[data-version-id="d-b1"]')?.getAttribute("data-active")).toBe("true"));
    const textarea = (await screen.findByLabelText("修改想法")) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "把夜航的灯再点亮一点" } });
    expect((screen.getByLabelText("修改想法") as HTMLTextAreaElement).value).toBe("把夜航的灯再点亮一点");

    // 外置空间胶囊行已撤销：首屏标题下不再有 .sf-field-spaces。
    expect(container.querySelector(".sf-field-spaces")).toBeNull();
    // Switch to A: B has an unsaved draft, so the shared guard asks first — keep drafts and go.
    await switchSpaceViaTitle("p-a");
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "保留草稿并离开" }));
    await waitFor(() => expect(screen.getByTestId("field-project-title").textContent).toBe("晨光短片"));
    await findStageTitle();
    await waitFor(() => expect((screen.getByLabelText("修改想法") as HTMLTextAreaElement).value).toBe(""));
    fireEvent.click(document.getElementById("field-tab-files")!);
    await screen.findByRole("heading", { level: 2, name: "项目资料" });
    fireEvent.click(document.getElementById("field-tab-settings")!);
    await screen.findByRole("heading", { level: 2, name: "目标文档" });
    fireEvent.click(document.getElementById("field-goal-edit-btn")!);
    const goalArea = (await screen.findByLabelText("编辑目标文档")) as HTMLTextAreaElement;
    fireEvent.change(goalArea, { target: { value: "A 空间的新目标草稿" } });

    // Back to B: A has an unsaved goal draft, so confirm keeping drafts first.
    await switchSpaceViaTitle("p-b");
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "保留草稿并离开" }));
    await waitFor(() => expect(screen.getByTestId("field-project-title").textContent).toBe("夜航海报"));
    await screen.findByRole("heading", { level: 2, name: "夜航海报初稿" });
    expect(document.getElementById("field-tab-active")?.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector('[data-version-id="d-b1"]')?.getAttribute("data-active")).toBe("true");
    expect((screen.getByLabelText("修改想法") as HTMLTextAreaElement).value).toBe("把夜航的灯再点亮一点");

    // Back to A: B still holds its draft, confirm keeping drafts; A's tab stays 项目设置, goal draft restored.
    await switchSpaceViaTitle("p-a");
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "保留草稿并离开" }));
    await waitFor(() => expect(screen.getByTestId("field-project-title").textContent).toBe("晨光短片"));
    await screen.findByRole("heading", { level: 2, name: "目标文档" });
    expect(document.getElementById("field-tab-settings")?.getAttribute("aria-selected")).toBe("true");
    expect((screen.getByLabelText("编辑目标文档") as HTMLTextAreaElement).value).toBe("A 空间的新目标草稿");
  });
});

describe("S1 现场 · 正在推进真实数据与空态", () => {
  it("空成果列表显示真实空态，不放假作品卡，也不画假进度条", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-empty");
    const { container } = render(<FieldSpacePage />);
    await screen.findByText("这个现场还没有成果需求");
    expect(container.querySelectorAll("[data-outcome-id]").length).toBe(0);
    expect(container.querySelectorAll("[data-work-id]").length).toBe(0);
    expect(screen.queryByTestId("field-progress-pct")).toBeNull();
    expect(container.textContent).not.toContain("海光诗集");
    expect(container.textContent).not.toContain("让窗户再开大一点");
  });

  it("渲染真实成果标题、版本签、版本说明与批注；切换版本后拉取该版本真实预览，绝无沙箱假文案", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const { container } = render(<FieldSpacePage />);
    await findStageTitle();

    // real backend text
    expect(await screen.findByText(/按意见把标题放大，补了晨光光晕/)).toBeTruthy();
    expect(await screen.findByText("标题可以再大一点")).toBeTruthy();
    expect(container.querySelector('[data-version-id="d-a2"]')?.getAttribute("data-active")).toBe("true");
    expect(screen.getByTestId("field-progress-pct").textContent).toContain("2/4 项");
    expect(screen.getByTestId("field-progress-pct").textContent).toContain("50%");

    for (const bad of ["海光诗集", "让窗户再开大一点", "10:24"]) {
      expect(container.textContent || "").not.toContain(bad);
    }

    // switch to V1: uses the real artifact-view preview URL and V1 summary
    fireEvent.click(container.querySelector('[data-version-id="d-a1"]')!);
    await waitFor(() => expect(container.querySelector('[data-version-id="d-a1"]')?.getAttribute("data-active")).toBe("true"));
    expect(await screen.findByText(/完成了第一版构图/)).toBeTruthy();
    await waitFor(() => {
      const img = container.querySelector<HTMLImageElement>('img[src="/superfish/api/n1/file?deliveryId=d-a1"]');
      expect(img).toBeTruthy();
    });
    expect(backend.callsTo("GET", "/superfish/api/n1/projects/p-a/artifact-view/d-a1").length).toBeGreaterThanOrEqual(1);
  });
});

describe("S1 现场 · 收下这一版（验收）", () => {
  it("成功：POST /n1/outcomes/out-a1/accept {versionId: d-a2} 后按钮变已收下", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    render(<FieldSpacePage />);
    await findStageTitle();

    const btn = screen.getByTestId("field-accept-btn");
    expect(btn.textContent).toContain("收下这一版");
    fireEvent.click(btn);
    await waitFor(() => expect(screen.getByTestId("field-accept-btn").textContent).toContain("已收下这一版"));
    const accepts = backend.callsTo("POST", "/superfish/api/n1/outcomes/out-a1/accept");
    expect(accepts).toHaveLength(1);
    expect(accepts[0]!.body).toEqual({ versionId: "d-a2" });
    expect(backend.spaces[0].outcomes[0].status).toBe("done");
    expect(screen.getByTestId("field-accept-btn").disabled).toBe(true);
  });

  it("失败（500）：显示 role=alert 真实错误，状态与按钮不假变成已收下，可再次点击", async () => {
    backend.flags.failAccept = true;
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const { container } = render(<FieldSpacePage />);
    await findStageTitle();

    fireEvent.click(screen.getByTestId("field-accept-btn"));
    const errBox = await screen.findByTestId("field-accept-error");
    expect(errBox.getAttribute("role")).toBe("alert");
    expect(errBox.textContent).toContain("验收保存失败：数据库暂时不可用");
    expect(screen.getByTestId("field-accept-btn").textContent).not.toContain("已收下这一版");
    expect((screen.getByTestId("field-accept-btn") as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByTestId("field-outcome-status").textContent).toBe("待你审片");
    await waitFor(() => {
      const feedback = container.querySelector<HTMLElement>(".sf-field-root .sf-feedback");
      expect(feedback?.textContent ?? "").toContain("没有收下这一版");
    }, { timeout: 8000 });
    expect(backend.callsTo("POST", "/superfish/api/n1/outcomes/out-a1/accept")).toHaveLength(1);
    expect(backend.spaces[0].outcomes[0].status).toBe("review");
  });
});

describe("S1 现场 · 提出成果需求（统一内核：真实创建 / 回执 / 防重复）", () => {
  /** 现场所有短消息走共享 Feedback 独立浮层，不再有旧的 field-notice 行内块。 */
  const feedbackEl = (): HTMLElement | null => document.querySelector<HTMLElement>(".sf-field-root .sf-feedback");

  it("2xx 成功：真实创建后才进回执；缺回执的服务如实提示未确认，不夸报已接手；完成后清草稿并落新成果", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    render(<FieldSpacePage />);
    await findStageTitle();

    fireEvent.click(document.getElementById("field-open-commission")!);
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("成果名称"), { target: { value: "做一张定档海报" } });
    fireEvent.change(within(dialog).getByLabelText("交付要求与验收约定"), { target: { value: "做一张定档海报\n深蓝底色，大字标题" } });
    fireEvent.click(within(dialog).getByRole("radio", { name: /横画幅 16:9/ }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /统筹间|制片/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "创建需求" }));

    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes").length).toBe(1));
    const body = backend.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")[0]!.body;
    expect(body.name).toBe("做一张定档海报");
    expect(body.spec).toContain("做一张定档海报");
    expect(body.spec).toContain("画幅参考：横画幅 16:9");
    expect(body.teamSessionUids).toEqual(["s-a-pm"]);

    // 回执留在弹窗内：旧服未返回 initialReceipt 时只提示「投递结果未确认」，绝不编造已送达。
    const receipt = await within(dialog).findByTestId("commission-receipt");
    await waitFor(() => expect(receipt.textContent).toContain("需求已保存，投递结果未确认"));
    expect(receipt.textContent).toContain("不能视为投递成功");
    for (const overclaim of ["伙伴已接手", "伙伴已开始制作", "已开始制作", "已送达"]) {
      expect(receipt.textContent).not.toContain(overclaim);
    }
    // 回执阶段弹窗仍开着；点「完成」才关。
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(feedbackEl()?.textContent || "").toContain("已创建成果需求「做一张定档海报」"));
    expect(feedbackEl()?.getAttribute("data-tone")).toBe("warn");
    const notice = feedbackEl()?.textContent || "";
    expect(notice).toContain("记录已创建，但投递未确认");
    expect(notice).toContain("不能视为投递成功");
    expect(notice).not.toContain("深蓝底色");
    expect(notice).not.toContain("画幅参考");
    for (const overclaim of ["伙伴已接手", "伙伴已开始制作", "已开始制作", "已送达"]) {
      expect(notice).not.toContain(overclaim);
    }
    await findStageTitle("做一张定档海报");
    expect(backend.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes").length).toBe(1);
    // 创建成功后草稿已清：再开是空表单，不会重新提交出第二条。
    fireEvent.click(document.getElementById("field-open-commission")!);
    const fresh = await screen.findByRole("dialog");
    expect((within(fresh).getByLabelText("成果名称") as HTMLInputElement).value).toBe("");
    expect(backend.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes").length).toBe(1);
  });

  it("在途：按钮禁用并显示正在提交，弹窗不关、不提前报成功；真实响应返回后进回执", async () => {
    let release!: () => void;
    backend.flags.createOutcomeGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    render(<FieldSpacePage />);
    await findStageTitle();

    fireEvent.click(document.getElementById("field-open-commission")!);
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("成果名称"), { target: { value: "在途需求" } });
    fireEvent.change(within(dialog).getByLabelText("交付要求与验收约定"), { target: { value: "在途需求说明" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建需求" }));

    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes").length).toBe(1));
    const busyBtn = within(dialog).getByRole("button", { name: /正在提交/ }) as HTMLButtonElement;
    expect(busyBtn.disabled).toBe(true);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(feedbackEl()).toBeNull();
    expect(backend.spaces[0].outcomes.some((o: any) => o.name === "在途需求")).toBe(false);

    release();
    const receipt = await within(dialog).findByTestId("commission-receipt");
    expect(receipt.textContent).toContain("已保存需求记录（未投递）");
    expect(backend.spaces[0].outcomes.some((o: any) => o.name === "在途需求")).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(feedbackEl()?.textContent || "").toContain("已创建成果需求「在途需求」"));
    expect(feedbackEl()?.getAttribute("data-tone")).toBe("warn");
    expect(feedbackEl()?.textContent || "").toContain("投递未确认");
  });

  it("未绑定会话：可创建记录但如实提示未投递；弹窗与想法区都提示先绑定会话", async () => {
    backend.spaces[0].sessions = [];
    backend.spaces[0].settings = { managerSessionUid: null, maxNudgeRounds: 2 };
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    render(<FieldSpacePage />);
    await findStageTitle();
    expect(await screen.findByText(/本现场还没有绑定的会话/)).toBeTruthy();

    fireEvent.click(document.getElementById("field-open-commission")!);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/这次只保存需求记录，不会投递/)).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("成果名称"), { target: { value: "先记下来的第一条需求" } });
    fireEvent.change(within(dialog).getByLabelText("交付要求与验收约定"), { target: { value: "先保存不改需求说明" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建需求" }));

    await waitFor(() => expect(backend.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes").length).toBe(1));
    const body = backend.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")[0]!.body;
    expect(body.teamSessionUids).toEqual([]);
    const receipt = await within(dialog).findByTestId("commission-receipt");
    expect(receipt.textContent).toContain("已保存需求记录（未投递）");
    expect(receipt.textContent).toContain("本次仅保存记录，未投递");
    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(feedbackEl()?.textContent || "").toContain("已创建成果需求「先记下来的第一条需求」"));
    expect(feedbackEl()?.getAttribute("data-tone")).toBe("warn");
    expect(feedbackEl()?.textContent || "").toContain("投递未确认");
  });

  it("失败：弹窗保持打开、弹窗内 role=alert 显示真实错误、草稿原地保留并可直接重试成功", async () => {
    backend.flags.failCreateOutcome = true;
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    render(<FieldSpacePage />);
    await findStageTitle();

    fireEvent.click(document.getElementById("field-open-commission")!);
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("成果名称"), { target: { value: "会失败的成果需求" } });
    fireEvent.change(within(dialog).getByLabelText("交付要求与验收约定"), { target: { value: "失败后重试的说明" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建需求" }));
    const err = await within(dialog).findByText("成果需求保存暂时失败");
    expect(err.getAttribute("role")).toBe("alert");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect((within(dialog).getByLabelText("成果名称") as HTMLInputElement).value).toBe("会失败的成果需求");
    expect((within(dialog).getByLabelText("交付要求与验收约定") as HTMLTextAreaElement).value).toBe("失败后重试的说明");
    expect((within(dialog).getByRole("button", { name: "创建需求" }) as HTMLButtonElement).disabled).toBe(false);
    expect(feedbackEl()).toBeNull();
    expect(backend.spaces[0].outcomes.some((o: any) => o.name === "会失败的成果需求")).toBe(false);

    backend.flags.failCreateOutcome = false;
    fireEvent.click(within(dialog).getByRole("button", { name: "创建需求" }));
    expect((await within(dialog).findByTestId("commission-receipt")).textContent).toContain("已保存需求记录（未投递）");
    expect(backend.spaces[0].outcomes.filter((o: any) => o.name === "会失败的成果需求")).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(feedbackEl()?.textContent || "").toContain("已创建成果需求「会失败的成果需求」"));
    expect(feedbackEl()?.getAttribute("data-tone")).toBe("warn");
    expect(feedbackEl()?.textContent || "").toContain("记录已创建，但投递未确认");

    fireEvent.click(document.getElementById("field-open-commission")!);
    const fresh = await screen.findByRole("dialog");
    expect((within(fresh).getByLabelText("成果名称") as HTMLInputElement).value).toBe("");
    expect((within(fresh).getByLabelText("交付要求与验收约定") as HTMLTextAreaElement).value).toBe("");
  });

  it("真实回执分流：全部确认开跑→tone=ok；部分失败→tone=warn 且弹窗重试入口与现场查看/重投入口不被隐藏", async () => {
    const innerFetch = backend.fetchMock;
    let receiptMode: "running" | "partial" = "running";
    vi.stubGlobal("fetch", async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : String(input?.url ?? input);
      const method = String(init?.method ?? "GET").toUpperCase();
      const res = await innerFetch(input, init);
      if (method === "POST" && url.endsWith("/n1/projects/p-a/outcomes") && res.ok) {
        const payload = JSON.parse(await res.text());
        const created = payload?.data;
        const team: string[] = Array.isArray(created?.teamSessionUids) ? created.teamSessionUids : [];
        if (created && team.length > 0) {
          const partial = receiptMode === "partial";
          created.initialReceipt = {
            requestedCount: team.length,
            confirmedRunningCount: partial ? team.length - 1 : team.length,
            queuedUnconfirmedCount: 0,
            failedCount: partial ? 1 : 0,
            perSession: team.map((uid, idx) => ({
              sessionUid: uid,
              status: partial && idx === team.length - 1 ? "failed" : "running",
              message: partial && idx === team.length - 1 ? "目标会话忙线未接收" : "会话已确认接收",
            })),
            honestSummary: partial ? `${team.length - 1} 个已确认开跑，1 个投递失败` : `${team.length} 个已确认开跑`,
          };
        }
        return {
          ok: true, status: res.status,
          text: async () => JSON.stringify(payload),
          json: async () => payload,
        } as unknown as Response;
      }
      return res;
    });

    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    render(<FieldSpacePage />);
    await findStageTitle();

    fireEvent.click(document.getElementById("field-open-commission")!);
    const dlg1 = await screen.findByRole("dialog");
    fireEvent.change(within(dlg1).getByLabelText("成果名称"), { target: { value: "全量确认回执需求" } });
    fireEvent.change(within(dlg1).getByLabelText("交付要求与验收约定"), { target: { value: "全量确认回执需求说明" } });
    fireEvent.click(within(dlg1).getByRole("checkbox", { name: /统筹间|制片/ }));
    fireEvent.click(within(dlg1).getByRole("button", { name: "创建需求" }));
    const okReceipt = await within(dlg1).findByTestId("commission-receipt");
    await waitFor(() => expect(okReceipt.getAttribute("data-tone")).toBe("ok"));
    fireEvent.click(within(dlg1).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(feedbackEl()?.getAttribute("data-tone")).toBe("ok"));
    expect(feedbackEl()?.textContent || "").toContain("已创建成果需求「全量确认回执需求」");
    expect(feedbackEl()?.textContent || "").toContain("已确认开跑");
    expect(feedbackEl()?.textContent || "").not.toContain("投递未确认");

    receiptMode = "partial";
    fireEvent.click(document.getElementById("field-open-commission")!);
    const dlg2 = await screen.findByRole("dialog");
    fireEvent.change(within(dlg2).getByLabelText("成果名称"), { target: { value: "部分失败回执需求" } });
    fireEvent.change(within(dlg2).getByLabelText("交付要求与验收约定"), { target: { value: "部分失败回执需求说明" } });
    const enabledBoxes = (within(dlg2).getAllByRole("checkbox") as HTMLInputElement[]).filter((b) => !b.disabled);
    expect(enabledBoxes.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(enabledBoxes[0]!);
    fireEvent.click(enabledBoxes[1]!);
    fireEvent.click(within(dlg2).getByRole("button", { name: "创建需求" }));
    const warnReceipt = await within(dlg2).findByTestId("commission-receipt");
    await waitFor(() => expect(warnReceipt.getAttribute("data-kind")).toBe("partial-failure"));
    expect(warnReceipt.textContent).toContain("目标会话忙线未接收");
    expect(within(dlg2).getByRole("button", { name: "重试失败会话" })).toBeTruthy();

    fireEvent.click(within(dlg2).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(feedbackEl()?.getAttribute("data-tone")).toBe("warn"));
    const warnText = feedbackEl()?.textContent || "";
    expect(warnText).toContain("已创建成果需求「部分失败回执需求」");
    expect(warnText).toContain("记录已创建，但投递未确认");
    expect(warnText).toContain("1 个投递失败");
    expect(warnText).toContain("不能视为投递成功");
    await findStageTitle("部分失败回执需求");
    expect(screen.getByLabelText("修改想法")).toBeTruthy();
    expect(backend.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")).toHaveLength(2);
  });

  it("旧服首投无回执→显式重新投递成功→关闭按最终回执给 ok；/ask 带结构化 redelivery 语义且不重复建单", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    render(<FieldSpacePage />);
    await findStageTitle();
    fireEvent.click(document.getElementById("field-open-commission")!);
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("成果名称"), { target: { value: "重投成功片头" } });
    fireEvent.change(within(dialog).getByLabelText("交付要求与验收约定"), { target: { value: "重投成功片头说明" } });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /统筹间|制片/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "创建需求" }));
    const receipt = await within(dialog).findByTestId("commission-receipt");
    await waitFor(() => expect(receipt.getAttribute("data-kind")).toBe("unconfirmed"));
    expect(receipt.getAttribute("data-tone")).toBe("warn");
    const createdId = backend.spaces[0].outcomes[0].id as string;
    const askPath = `/superfish/api/n1/outcomes/${createdId}/ask`;

    fireEvent.click(within(dialog).getByRole("button", { name: "重新推送并获取回执" }));
    await waitFor(() => expect(backend.callsTo("POST", askPath)).toHaveLength(1));
    const askBody = backend.callsTo("POST", askPath)[0]!.body;
    expect(askBody).toMatchObject({
      targetSessionUids: ["s-a-pm"], isRevision: false, intent: "redelivery",
    });
    expect(askBody.text).toContain("重新投递原需求");
    await waitFor(() => expect(within(dialog).getByTestId("commission-receipt").getAttribute("data-kind")).toBe("running"));
    expect(within(dialog).getByTestId("commission-receipt").getAttribute("data-tone")).toBe("ok");
    expect(backend.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes")).toHaveLength(1);

    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.querySelector<HTMLElement>(".sf-field-root .sf-feedback")?.getAttribute("data-tone")).toBe("ok"));
    const notice = document.querySelector<HTMLElement>(".sf-field-root .sf-feedback")?.textContent || "";
    expect(notice).toContain("已创建成果需求「重投成功片头」");
    expect(notice).toContain("1 个会话已确认开跑");
    expect(notice).not.toContain("投递未确认");
    expect(notice).not.toContain("投递失败");
  });

  it("关闭再打开：未提交的草稿按空间保留并恢复（不会因关窗丢失）", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    render(<FieldSpacePage />);
    await findStageTitle();
    fireEvent.click(document.getElementById("field-open-commission")!);
    let dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("成果名称"), { target: { value: "写了一半的委托草稿" } });
    fireEvent.change(within(dialog).getByLabelText("交付要求与验收约定"), { target: { value: "先写一半的要求说明" } });
    fireEvent.click(within(dialog).getByRole("button", { name: /参考说明 \/ 参考链接/ }));
    fireEvent.change(within(dialog).getByLabelText("参考说明（可选）"), { target: { value: "参考某张旧海报" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(document.getElementById("field-open-commission")!);
    dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("成果名称") as HTMLInputElement).value).toBe("写了一半的委托草稿");
    expect((within(dialog).getByLabelText("交付要求与验收约定") as HTMLTextAreaElement).value).toBe("先写一半的要求说明");
    expect((within(dialog).getByLabelText("参考说明（可选）") as HTMLInputElement).value).toBe("参考某张旧海报");
  });
});
describe("S1 现场 · navTarget 深链", () => {
  it("materials→项目资料；sessions→项目设置并露出会话归属；workId/versionId→正在推进选中；同 seq 不重放，新 seq 才响应", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const handled: number[] = [];
    const onNavTargetHandled = (seq: number): void => {
      handled.push(seq);
    };
    const { container, rerender } = render(
      <FieldSpacePage
        navTarget={{ key: "p-a", view: "materials", seq: 1 }}
        onNavTargetHandled={onNavTargetHandled}
      />,
    );
    await screen.findByRole("heading", { level: 2, name: "项目资料" });
    expect(document.getElementById("field-tab-files")?.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(handled).toContain(1));

    rerender(
      <FieldSpacePage
        navTarget={{ key: "p-a", view: "sessions", seq: 2 }}
        onNavTargetHandled={onNavTargetHandled}
      />,
    );
    await screen.findByRole("heading", { level: 2, name: "会话归属" });
    expect(document.getElementById("field-tab-settings")?.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(handled).toContain(2));

    rerender(
      <FieldSpacePage
        navTarget={{ key: "p-a", view: "results", workId: "out-a1", versionId: "d-a1", seq: 3 }}
        onNavTargetHandled={onNavTargetHandled}
      />,
    );
    await findStageTitle();
    await waitFor(() => expect(container.querySelector('[data-version-id="d-a1"]')?.getAttribute("data-active")).toBe("true"));
    expect(document.getElementById("field-tab-active")?.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(handled.filter((s) => s === 3)).toHaveLength(1));

    // user manually moves to 项目资料; same seq rerender must NOT pull them back
    fireEvent.click(document.getElementById("field-tab-files")!);
    await screen.findByRole("heading", { level: 2, name: "项目资料" });
    rerender(
      <FieldSpacePage
        navTarget={{ key: "p-a", view: "results", workId: "out-a1", versionId: "d-a1", seq: 3 }}
        onNavTargetHandled={onNavTargetHandled}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(document.getElementById("field-tab-files")?.getAttribute("aria-selected")).toBe("true");
    expect(handled.filter((s) => s === 3)).toHaveLength(1);

    // a new seq is applied
    rerender(
      <FieldSpacePage
        navTarget={{ key: "p-a", view: "results", workId: "out-a2", seq: 4 }}
        onNavTargetHandled={onNavTargetHandled}
      />,
    );
    await findStageTitle("夜航海报");
    expect(document.getElementById("field-tab-active")?.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(handled).toContain(4));
  });

  it("key 为空且带 botId：停留当前空间，切项目设置 → 会话归属并预选该伙伴", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const handled: number[] = [];
    const onNavTargetHandled = (seq: number): void => {
      handled.push(seq);
    };
    render(<FieldSpacePage navTarget={{ key: "", botId: "bot-extra", seq: 1 }} onNavTargetHandled={onNavTargetHandled} />);
    await screen.findByRole("heading", { level: 2, name: "会话归属" });
    expect(screen.getByTestId("field-project-title").textContent).toBe("晨光短片");
    expect(document.getElementById("field-tab-settings")?.getAttribute("aria-selected")).toBe("true");
    // The deep link ITSELF must open the reused binding panel (no manual click) and preselect the partner.
    const hint = await screen.findByText(/已为你预选伙伴/);
    expect(hint.textContent).toContain("勾选要绑定给它的会话");
    const botSelect = (await screen.findByLabelText("统一指派伙伴")) as HTMLSelectElement;
    expect(botSelect.value).toBe("bot-extra");
    expect(document.querySelector('[data-testid="field-sessions-panel"]')).toBeTruthy();
    await waitFor(() => expect(handled).toContain(1));
  });
});

describe("S1 现场 · M-03 深链精确定位与缺失不回退", () => {
  it("workId 不存在：不回退展示别的作品、不能收下；说明原因并在点「回到本现场默认作品」后恢复", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const handled: number[] = [];
    const { container } = render(
      <FieldSpacePage navTarget={{ key: "p-a", view: "results", workId: "out-missing", seq: 1 }} onNavTargetHandled={(s) => handled.push(s)} />,
    );
    const blocked = await screen.findByTestId("field-target-blocked");
    await waitFor(() => expect(blocked.textContent).toContain("没有找到指定的作品或版本"));
    expect(blocked.textContent).toContain("out-missing");
    await waitFor(() => expect(handled).toContain(1));
    // Nothing else is presented as if it were the target, and acceptance is unreachable.
    expect(container.querySelector("[data-version-id]")).toBeNull();
    expect(document.getElementById("field-accept-btn")).toBeNull();
    expect(screen.queryByRole("heading", { level: 2, name: "晨光短片主视觉" })).toBeNull();
    expect(screen.queryByRole("heading", { level: 2, name: "夜航海报" })).toBeNull();

    fireEvent.click(within(blocked).getByRole("button", { name: "回到本现场默认作品" }));
    await findStageTitle();
    expect(screen.queryByTestId("field-target-blocked")).toBeNull();
    expect(document.getElementById("field-accept-btn")).toBeTruthy();
  });

  it("指定作品里没有该版本：说明作品与版本、不展示成别的版本；只给 versionId 时定位到所属作品与版本", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const handled: number[] = [];
    const { container, rerender } = render(
      <FieldSpacePage navTarget={{ key: "p-a", view: "results", workId: "out-a1", versionId: "d-nope", seq: 1 }} onNavTargetHandled={(s) => handled.push(s)} />,
    );
    const blocked = await screen.findByTestId("field-target-blocked");
    await waitFor(() => expect(blocked.textContent).toContain("作品「晨光短片主视觉」里没有指定的版本（d-nope）"));
    expect(container.querySelector("[data-version-id]")).toBeNull();
    expect(document.getElementById("field-accept-btn")).toBeNull();
    fireEvent.click(within(blocked).getByRole("button", { name: "回到本现场默认作品" }));
    await findStageTitle();

    // versionId alone resolves its owning outcome and the exact version (d-a1 is not the default d-a2).
    rerender(
      <FieldSpacePage navTarget={{ key: "p-a", view: "results", versionId: "d-a1", seq: 2 }} onNavTargetHandled={(s) => handled.push(s)} />,
    );
    await screen.findByTestId("field-outcome-status");
    await waitFor(() => expect(container.querySelector('[data-version-id="d-a1"]')?.getAttribute("data-active")).toBe("true"));
    expect(container.querySelector('[data-version-id="d-a2"]')?.getAttribute("data-active")).toBe("false");
    expect(screen.getByTestId("field-version-label").textContent).toContain("第 1 版");
    expect(document.getElementById("field-tab-active")?.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(handled).toContain(2));
  });

  it("krId 单独传入：自动打开目标进度面板并高亮指定关键成果；找不到时诚实说明并保留全部列表", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const handled: number[] = [];
    const { rerender } = render(
      <FieldSpacePage navTarget={{ key: "p-a", view: "results", krId: "kr-a2", seq: 1 }} onNavTargetHandled={(s) => handled.push(s)} />,
    );
    await findStageTitle();
    await waitFor(() => {
      expect(document.querySelector('[data-kr-panel="kr-a2"]')?.getAttribute("data-focused")).toBe("true");
    });
    expect(within(document.querySelector<HTMLElement>('[data-kr-panel="kr-a2"]')!).getByTestId("field-kr-focused").textContent).toContain("已定位");
    expect(screen.getByRole("heading", { name: "目标进度与关键成果" })).toBeTruthy();
    expect(document.querySelector('[data-kr-panel="kr-a1"]')?.getAttribute("data-focused")).toBeNull();
    await waitFor(() => expect(handled).toContain(1));

    rerender(
      <FieldSpacePage navTarget={{ key: "p-a", view: "results", krId: "kr-missing", seq: 2 }} onNavTargetHandled={(s) => handled.push(s)} />,
    );
    const miss = await screen.findByTestId("field-kr-focus-missing");
    expect(miss.textContent).toContain("kr-missing");
    expect(document.querySelector('[data-kr-panel="kr-a1"]')).toBeTruthy();
    expect(document.querySelector('[data-kr-panel="kr-a2"]')).toBeTruthy();
    // kr-a3 是 legacy_unreviewed：历史分组默认折叠，不混入当前关键成果。
    expect(document.querySelector('[data-kr-panel="kr-a3"]')).toBeNull();
    expect(document.getElementById("field-kr-history-legacy")?.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTestId("field-kr-summary").textContent).toContain("当前 2");
    expect(screen.getByTestId("field-kr-summary").textContent).toContain("历史未评审 1");
    fireEvent.click(document.getElementById("field-kr-history-legacy")!);
    expect(document.querySelector('[data-kr-panel="kr-a3"]')).toBeTruthy();
    expect(document.querySelector('[data-kr-panel="kr-missing"]')).toBeNull();
    await waitFor(() => expect(handled).toContain(2));
  });

  it("workId 找不到但带 krId：不只抛缺失，还打开关键成果面板定位该 kr 并在提示里说明", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const handled: number[] = [];
    render(
      <FieldSpacePage
        navTarget={{ key: "p-a", view: "results", workId: "d-delivery-gone", krId: "kr-a1", seq: 1 }}
        onNavTargetHandled={(s) => handled.push(s)}
      />,
    );
    const blocked = await screen.findByTestId("field-target-blocked");
    await waitFor(() => expect(blocked.textContent).toContain("d-delivery-gone"));
    await waitFor(() => expect(document.querySelector('[data-kr-panel="kr-a1"]')?.getAttribute("data-focused")).toBe("true"));
    await waitFor(() => expect(fieldFeedbackText()).toContain("已改为定位关键成果（kr-a1）"));
    await waitFor(() => expect(handled).toContain(1));
  });

  it("同一个设置锚点换新 seq 仍会重新滚动定位", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const spy = vi.fn();
    const proto = Element.prototype as unknown as { scrollIntoView?: (...args: unknown[]) => void };
    const original = proto.scrollIntoView;
    proto.scrollIntoView = spy;
    try {
      const { rerender } = render(<FieldSpacePage navTarget={{ key: "p-a", view: "sessions", seq: 1 }} />);
      await screen.findByRole("heading", { level: 2, name: "会话归属" });
      await waitFor(() => expect(spy.mock.calls.length).toBeGreaterThanOrEqual(1));
      const first = spy.mock.calls.length;
      rerender(<FieldSpacePage navTarget={{ key: "p-a", view: "sessions", seq: 2 }} />);
      await waitFor(() => expect(spy.mock.calls.length).toBeGreaterThan(first));
    } finally {
      if (original) proto.scrollIntoView = original;
      else delete proto.scrollIntoView;
    }
  });
});
describe("S1 现场 · M-06 视觉签名 / L-01 L-02 批注调用侧 / L-04 封面并发 / M-09 失焦暂停", () => {
  function addVideoVersion(): void {
    const spA = backend.spaces.find((s: any) => s.id === "p-a");
    const template = spA.outcomes[0].versions[0];
    spA.outcomes[0].versions.push({
      ...template,
      id: "d-vid",
      groupId: "g-vid",
      versionLabel: "第 3 版",
      kind: "video",
      title: "预告片",
      uri: "/superfish/api/n1/file?deliveryId=d-vid",
      summary: "30 秒预告片",
      createdAt: "2026-12-30T08:00:00.000Z",
    });
    spA.views["d-vid"] = {
      ...spA.views["d-a1"],
      deliveryId: "d-vid",
      versionLabel: "第 3 版",
      title: "预告片",
      kind: "video",
      summary: "30 秒预告片",
      snapshot: null,
      annotations: [],
      preview: {
        kind: "video",
        url: "/superfish/api/n1/file?deliveryId=d-vid",
        durationSeconds: 30,
        previewQuality: "native",
        notice: null,
      },
    };
  }

  it("M-06：主舞台四角取景框存在；胶片签用真实缩略图/类型图标，版本名只出现一次", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const { container } = render(<FieldSpacePage />);
    await findStageTitle();
    const corners = container.querySelector(".sf-field-viewport .sf-lens-corners");
    expect(corners).toBeTruthy();
    expect(corners?.getAttribute("aria-hidden")).toBe("true");
    const filmA2 = (): HTMLElement => container.querySelector<HTMLElement>('[data-version-id="d-a2"]')!;
    expect(filmA2().querySelector(".sf-field-film-label")?.textContent).toBe("第 2 版");
    // mat no longer repeats the version name as text; it carries an icon until the real thumbnail view loads
    expect(filmA2().querySelector(".sf-field-film-mat")?.textContent).toBe("");
    await waitFor(() => expect(filmA2().querySelector(".sf-field-film-mat img")).toBeTruthy());
    expect(filmA2().querySelector(".sf-field-film-mat img")?.getAttribute("src")).toContain("deliveryId=d-a2");
    expect((filmA2().textContent || "").split("第 2 版").length - 1).toBe(1);
    // a non-image version keeps a type icon in the mat, still only one version name
    expect(container.querySelector('[data-version-id="d-a1"] .sf-field-film-mat')?.textContent).toBe("");
  });

  it("M-06：图片换版时旧图垫底、新图 onLoad 后交叉淡入，约 260ms 后移除旧图", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList);
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const { container } = render(<FieldSpacePage />);
    await findStageTitle();
    const imgA2 = await waitFor(() => {
      const el = container.querySelector<HTMLImageElement>('img[src="/superfish/api/n1/file?deliveryId=d-a2"]');
      expect(el).toBeTruthy();
      return el!;
    });
    fireEvent.load(imgA2);
    await waitFor(() => expect(container.querySelector<HTMLImageElement>('img[src="/superfish/api/n1/file?deliveryId=d-a2"]')?.style.display).toBe("block"));

    fireEvent.click(container.querySelector('[data-version-id="d-a1"]')!);
    const imgA1 = await waitFor(() => {
      const el = container.querySelector<HTMLImageElement>('img[src="/superfish/api/n1/file?deliveryId=d-a1"]');
      expect(el).toBeTruthy();
      return el!;
    });
    // while the next picture loads, the previous picture stays visible instead of a blank skeleton
    expect(container.querySelector('img[src="/superfish/api/n1/file?deliveryId=d-a2"]')).toBeTruthy();
    fireEvent.load(imgA1);
    await waitFor(() => expect(container.querySelector(".sf-field-art-img-prev")?.getAttribute("src")).toContain("deliveryId=d-a2"));
    expect(container.querySelector(".sf-field-art-img-in")).toBeTruthy();
    await waitFor(() => expect(container.querySelector(".sf-field-art-img-prev")).toBeNull(), { timeout: 2000 });
    expect(container.querySelector('img[src="/superfish/api/n1/file?deliveryId=d-a1"]')).toBeTruthy();
  });

  it("L-01：文本批注先捕获快照，再按真实快照字节数提交选区，绝不提交 (0,0) 空选区", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-b");
    const { container } = render(<FieldSpacePage />);
    await screen.findByRole("heading", { level: 2, name: "夜航海报初稿" });
    fireEvent.click(container.querySelector('[data-version-id="d-b1"]')!);
    await waitFor(() => expect(container.querySelector('[data-version-id="d-b1"]')?.getAttribute("data-active")).toBe("true"));
    const spB = backend.spaces.find((s: any) => s.id === "p-b");
    expect(spB.views["d-b1"].snapshot ?? null).toBeNull();
    fireEvent.change(screen.getByLabelText("给这一版加一条批注"), { target: { value: "文案开头再短一点" } });
    fireEvent.click(document.getElementById("field-annotate-btn")!);
    await waitFor(() => expect(backend.calls.some((c) => c.method === "POST" && c.path.endsWith("/artifact-annotations"))).toBe(true));
    const annotations = backend.calls.filter((c) => c.method === "POST" && c.path.endsWith("/artifact-annotations"));
    const snapshots = backend.calls.filter((c) => c.method === "POST" && c.path.endsWith("/artifact-snapshots"));
    expect(annotations).toHaveLength(1);
    expect(annotations[0]!.body.anchor).toEqual({ kind: "text", start: 0, end: 2048 });
    expect(snapshots.length).toBeGreaterThanOrEqual(1);
    expect(backend.calls.indexOf(snapshots[0]!)).toBeLessThan(backend.calls.indexOf(annotations[0]!));
    await waitFor(() => expect(spB.views["d-b1"].snapshot).toBeTruthy());
  });

  it("L-02：时间锚点优先以服务端元数据时长为上限（解码器时长只作兜底），超出的位置夹回上限", async () => {
    addVideoVersion();
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const { container } = render(<FieldSpacePage />);
    await findStageTitle();
    fireEvent.click(container.querySelector('[data-version-id="d-vid"]')!);
    await waitFor(() => expect(container.querySelector('[data-version-id="d-vid"]')?.getAttribute("data-active")).toBe("true"));
    const video = await waitFor(() => {
      const el = container.querySelector("video");
      expect(el).toBeTruthy();
      return el as HTMLVideoElement;
    });
    // browser decoder reports a longer duration (41.5s) than the server metadata (30s), and playback is past 30s
    Object.defineProperty(video, "duration", { configurable: true, value: 41.5 });
    Object.defineProperty(video, "currentTime", { configurable: true, value: 35.678 });
    fireEvent.timeUpdate(video);
    fireEvent.change(screen.getByLabelText("给这一版加一条批注"), { target: { value: "这一段节奏很好" } });
    fireEvent.click(document.getElementById("field-annotate-btn")!);
    await waitFor(() => expect(backend.calls.some((c) => c.method === "POST" && c.path.endsWith("/artifact-annotations"))).toBe(true));
    const ann = backend.calls.find((c) => c.method === "POST" && c.path.endsWith("/artifact-annotations"))!;
    expect(ann.body.anchor).toEqual({ kind: "time", seconds: 30 });
  });

  it("L-04：全部作品缺失封面预览按批加载，同时在途至多 4 个，最终全部取回", async () => {
    const spA = backend.spaces.find((s: any) => s.id === "p-a");
    const baseOutcome = spA.outcomes[0];
    const baseVersion = baseOutcome.versions[0];
    const baseView = spA.views["d-a1"];
    for (let i = 1; i <= 7; i += 1) {
      const vid = `d-batch-${i}`;
      spA.outcomes.push({
        ...baseOutcome,
        id: `out-batch-${i}`,
        name: `批量作品 ${i}`,
        spec: `批量作品 ${i} 的需求`,
        status: "review",
        versions: [{ ...baseVersion, id: vid, title: `封面 ${i}`, uri: `C:\\workspace\\batch-${i}.png` }],
        events: [],
      });
      spA.views[vid] = {
        ...baseView,
        deliveryId: vid,
        outcomeId: `out-batch-${i}`,
        outcomeName: `批量作品 ${i}`,
        title: `封面 ${i}`,
        preview: { ...baseView.preview, url: `/superfish/api/n1/file?deliveryId=${vid}` },
      };
    }
    const originalFetch = backend.fetchMock;
    let inFlight = 0;
    let maxInFlight = 0;
    const viewHits: string[] = [];
    vi.stubGlobal("fetch", async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input?.url ?? "";
      if (url.includes("/artifact-view/")) {
        viewHits.push(url);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return await originalFetch(input, init);
        } finally {
          inFlight -= 1;
        }
      }
      return originalFetch(input, init);
    });
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    render(<FieldSpacePage />);
    await findStageTitle();
    fireEvent.click(document.getElementById("field-tab-works")!);
    await screen.findByRole("heading", { level: 2, name: "本现场全部作品" });
    await waitFor(() => expect(viewHits.filter((u) => u.includes("d-batch-")).length).toBeGreaterThanOrEqual(7), { timeout: 9000 });
    const hits = viewHits.filter((u) => u.includes("d-batch-"));
    expect(hits).toHaveLength(7);
    expect(new Set(hits).size).toBe(7);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    await waitFor(() => expect(inFlight).toBe(0));
  });

  it("M-09：失焦（isActive=false）时视频被暂停，未提交草稿与选中版本仍保留；回到前台草稿还在", async () => {
    addVideoVersion();
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    try {
      const { container, rerender } = render(<FieldSpacePage isActive />);
      await findStageTitle();
      fireEvent.click(container.querySelector('[data-version-id="d-vid"]')!);
      await waitFor(() => expect(container.querySelector('[data-version-id="d-vid"]')?.getAttribute("data-active")).toBe("true"));
      await waitFor(() => expect(container.querySelector("video")).toBeTruthy());
      fireEvent.change(screen.getByLabelText("修改想法"), { target: { value: "离开前还没发的想法" } });
      pauseSpy.mockClear();
      rerender(<FieldSpacePage isActive={false} />);
      await waitFor(() => expect(pauseSpy).toHaveBeenCalled());
      expect((screen.getByLabelText("修改想法") as HTMLTextAreaElement).value).toBe("离开前还没发的想法");
      expect(container.querySelector('[data-version-id="d-vid"]')?.getAttribute("data-active")).toBe("true");
      expect(container.querySelector("video")).toBeTruthy();
      rerender(<FieldSpacePage isActive />);
      expect((screen.getByLabelText("修改想法") as HTMLTextAreaElement).value).toBe("离开前还没发的想法");
      expect(container.querySelector('[data-version-id="d-vid"]')?.getAttribute("data-active")).toBe("true");
    } finally {
      pauseSpy.mockRestore();
    }
  });
});
describe("S1 现场 · 深链刷新真实项目列表（外部新建项目后）", () => {
  function addExternalSpace(id: string, key: string, name: string, goal: string): void {
    backend.spaces.push({
      id,
      key,
      name,
      goal,
      archived: false,
      classicStatus: "active",
      progress: { state: "not_started", label: "未开始", fraction: null, totalLeaves: 0, doneLeaves: 0, activeLeaves: 0, blockedLeaves: 0 },
      streams: [],
      bots: [],
      sessions: [],
      pool: [],
      settings: { managerSessionUid: null, maxNudgeRounds: 2 },
      outcomes: [],
      views: {},
      keyResults: [],
      krDeliveries: [],
      krProposals: [],
      goalProposals: [],
      steeringRoom: null,
      steeringMessages: [],
      historyById: {},
      library: { items: [], projects: [{ projectId: id, name }], members: [], supported: true, sources: [] },
    });
  }

  it("挂载后外部 /commit 新建项目：深链先刷新真实列表再按 key 打开新现场，绝不报未找到", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const handled: number[] = [];
    const onHandled = (s: number): void => {
      handled.push(s);
    };
    const { rerender } = render(<FieldSpacePage onNavTargetHandled={onHandled} />);
    await findStageTitle();
    expect(screen.getByTestId("field-project-title").textContent).toBe("晨光短片");
    const listCallsBefore = backend.callsTo("GET", "/superfish/api/n1/projects").length;
    // External /commit creates project B directly in backend memory — no UI click, no handleProjectCreated.
    addExternalSpace("p-ext", "kext", "外部新建现场", "外部新建现场的目标文档内容");
    expect(backend.spaces.some((s) => s.id === "p-ext")).toBe(true);
    rerender(<FieldSpacePage navTarget={{ key: "kext", view: "goal", seq: 99 }} onNavTargetHandled={onHandled} />);
    await waitFor(() => expect(screen.getByTestId("field-project-title").textContent).toBe("外部新建现场"));
    await screen.findByRole("heading", { level: 2, name: "目标文档" });
    expect(document.getElementById("field-tab-settings")?.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(screen.getByTestId("field-goal-content").textContent).toContain("外部新建现场的目标文档内容"));
    // The stale cached list was refreshed through the real list route while handling the deep link.
    expect(backend.callsTo("GET", "/superfish/api/n1/projects").length).toBeGreaterThan(listCallsBefore);
    expect(backend.callsTo("GET", "/superfish/api/n1/projects/p-ext").length).toBeGreaterThanOrEqual(1);
    expect(fieldFeedbackText()).not.toContain("没有找到这个现场");
    await waitFor(() => expect(handled).toContain(99));
    expect(window.sessionStorage.getItem(LAST_SPACE_KEY)).toBe("p-ext");
  });

  it("classic 业务 key → project.projectId(pid) 映射：刷新后的新列表按 pid 命中并打开正确空间", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const handled: number[] = [];
    const onHandled = (s: number): void => {
      handled.push(s);
    };
    const alias = "classic-alias-88";
    const rawFetch = backend.fetchMock;
    let aliasCalls = 0;
    vi.stubGlobal("fetch", async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : String(input?.url ?? input);
      const path = new URL(url, "http://localhost").pathname;
      if (path === `/superfish/api/projects/${alias}` && String(init?.method ?? "GET").toUpperCase() === "GET") {
        aliasCalls += 1;
        const payload = {
          ok: true,
          data: { project: { projectId: "p-ext2", key: "kext2", name: "经典映射现场" } },
          error: null,
          meta: { ts: "2026-12-30T09:00:00.000Z", durationMs: 1 },
        };
        return {
          ok: true,
          status: 200,
          json: async () => payload,
          text: async () => JSON.stringify(payload),
        } as unknown as Response;
      }
      return rawFetch(input, init);
    });
    const { rerender } = render(<FieldSpacePage onNavTargetHandled={onHandled} />);
    await findStageTitle();
    expect(backend.spaces.some((s) => s.id === "p-ext2")).toBe(false);
    addExternalSpace("p-ext2", "kext2", "经典映射现场", "经典映射现场的目标内容");
    rerender(<FieldSpacePage navTarget={{ key: alias, view: "goal", seq: 98 }} onNavTargetHandled={onHandled} />);
    await waitFor(() => expect(screen.getByTestId("field-project-title").textContent).toBe("经典映射现场"));
    await screen.findByRole("heading", { level: 2, name: "目标文档" });
    await waitFor(() => expect(screen.getByTestId("field-goal-content").textContent).toContain("经典映射现场的目标内容"));
    // classic detail was consulted both before the refresh (stale list → null) and after it (fresh list → pid hit)
    expect(aliasCalls).toBeGreaterThanOrEqual(2);
    expect(fieldFeedbackText()).not.toContain("没有找到这个现场");
    await waitFor(() => expect(handled).toContain(98));
    expect(window.sessionStorage.getItem(LAST_SPACE_KEY)).toBe("p-ext2");
  });

  it("刷新列表后仍不存在的假 key：仍如实提示未找到，不切走当前空间也不切目标页", async () => {
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    const handled: number[] = [];
    const onHandled = (s: number): void => {
      handled.push(s);
    };
    const { rerender } = render(<FieldSpacePage onNavTargetHandled={onHandled} />);
    await findStageTitle();
    const listCallsBefore = backend.callsTo("GET", "/superfish/api/n1/projects").length;
    rerender(<FieldSpacePage navTarget={{ key: "no-such-key-xyz", view: "goal", seq: 97 }} onNavTargetHandled={onHandled} />);
    const notice = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".sf-field-root .sf-feedback");
      if (!el) throw new Error("feedback not rendered yet");
      return el;
    });
    await waitFor(() => expect(notice.textContent).toContain("没有找到这个现场，可能已经被移除。"));
    // even the negative path first refreshed the real list once, then stayed honest
    expect(backend.callsTo("GET", "/superfish/api/n1/projects").length).toBeGreaterThan(listCallsBefore);
    expect(screen.getByTestId("field-project-title").textContent).toBe("晨光短片");
    expect(document.getElementById("field-tab-active")?.getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("heading", { level: 2, name: "目标文档" })).toBeNull();
    await waitFor(() => expect(handled).toContain(97));
  });
});
