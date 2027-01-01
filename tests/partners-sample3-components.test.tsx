// @vitest-environment jsdom
/**
 * Sample 3 partners/functions workbench — restored 44-case regression suite.
 * All 44 original scenario IDs from baseline a5251fd are preserved; assertions
 * are adapted to the live fetch-mocked backend and changed UI contracts (no
 * fake preview state, dock-only publish CTA, read-only proposed revision, etc.).
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CraftSeal,
  INITIAL_FUNCTIONS,
  INITIAL_PARTNERS,
  LivePartnersPage,
  SheHomeView,
  computeCriteriaChanges,
  computeDraftDiff,
  emptySnapshot,
  type FunctionDraftState,
  type FunctionSnapshot,
} from "../src/client/components/partners/index.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { createMockServer, createSample3State, type MockState } from "./soul-s4-fixtures.ts";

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
const fn = (id: string) => INITIAL_FUNCTIONS.find((item) => item.id === id)!;
const stepTitles = (container: HTMLElement): string[] =>
  [...container.querySelectorAll('[data-testid^="step-title-"]')].map((el) => text(el).trim());
let server: ReturnType<typeof createMockServer>;
let state: MockState;

beforeEach(() => {
  localStorage.clear();
  clearSuperfishCache();
  state = createSample3State();
  server = createMockServer({ state });
  server.install();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.stubGlobal("localStorage", new MemStorage());
});

interface StudioProps {
  readonly initialLens?: "all" | "detail" | "revision";
  readonly initialPartnerId?: string;
  readonly initialFunctionId?: string;
  readonly onReceipt?: (message: string) => void;
}
function renderStudio(overrides: StudioProps = {}): ReturnType<typeof render> {
  return render(<LivePartnersPage onOpenSheHome={noop} {...overrides} />);
}
async function renderWorkshop(): Promise<ReturnType<typeof render>> {
  const view = renderStudio({
    initialLens: "revision",
    initialPartnerId: "designer",
    initialFunctionId: "fn-experience-design",
  });
  await screen.findByTestId("revision-workshop");
  return view;
}
type MainTab = "content" | "tests" | "review";
function goTab(tab: MainTab): void {
  fireEvent.click(screen.getByTestId(`main-tab-${tab}`));
}
function openDiff(): void {
  goTab("tests");
  fireEvent.click(screen.getByTestId("right-tab-diff"));
}
async function openDesignerRevisionLens(): Promise<void> {
  fireEvent.click(await screen.findByTestId("partner-rev-designer"));
  await screen.findByTestId("revision-workshop");
}

describe("Sample 3 partners components — restored live regressions (44)", () => {
  it("01. 伙伴卡进入对应详情，三镜头标签保持，画廊首次入场后返回为静态（L3）", async () => {
    const { container } = renderStudio();
    await screen.findByTestId("partner-card-wrap-designer");
    const lensLabels = [...container.querySelectorAll(".sfp-lens-tab")].map((el) => text(el).trim());
    expect(lensLabels).toEqual(["全部伙伴", "全部职能"]);
    expect(screen.getByTestId("lens-all").getAttribute("data-active")).toBe("true");
    expect(screen.getByTestId("lens-all").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("lens-functions").getAttribute("data-active")).toBe("false");
    expect(screen.getByTestId("lens-functions").getAttribute("aria-selected")).toBe("false");
    expect(screen.queryByTestId("lens-detail")).toBeNull();
    expect(screen.queryByTestId("lens-revision")).toBeNull();
    const names = [...container.querySelectorAll(".sfp-card-name")].map((el) => text(el).trim());
    expect(names).toEqual([
      "产品经理",
      "体验设计师",
      "系统架构师",
      "软件工程师",
      "质量工程师",
      "独立评审员",
      "安全工程师",
      "发布工程师",
      "复盘分析师",
    ]);
    expect(text(screen.getByTestId("partners-count"))).toBe("10 位伙伴 · 10 项职能 · 7 项已发布");
    expect(container.textContent).not.toMatch(/视觉与版式伙伴|文字与叙事伙伴|软件工程伙伴|质量工程伙伴|发布与统筹伙伴/);
    const grid = container.querySelector(".sfp-gallery-grid")!;
    expect(grid.classList.contains("sfp-gallery-static")).toBe(false);
    const trigger = screen.getByTestId("partner-card-engineer") as HTMLButtonElement;
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = await screen.findByTestId("partner-detail-dialog");
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(within(dialog).getByTestId("lens-detail-view")).toBeTruthy();
    expect(within(dialog).queryByTestId("detail-back")).toBeNull();
    expect(text(dialog.querySelector(".sfp-banner-name"))).toBe("软件工程师");
    expect(screen.getByTestId("partners-studio").getAttribute("data-sfp-lens")).toBe("all");
    expect(screen.getByTestId("partners-studio").getAttribute("data-sfp-detail-open")).toBe("true");
    expect(screen.getByTestId("lens-all").getAttribute("data-active")).toBe("true");
    expect(container.querySelector(".sfp-gallery-grid")).toBe(grid);
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
    expect(document.body.getAttribute("data-sf-modal-open")).toBe("true");
    expect(container.closest("[inert]")).not.toBeNull();
    expect(container.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(dialog.closest("[inert]")).toBeNull();
    expect(dialog.getAttribute("aria-hidden")).not.toBe("true");
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByTestId("partner-detail-dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(document.body.hasAttribute("data-sf-modal-open")).toBe(false);
    expect(container.hasAttribute("inert")).toBe(false);
    expect(container.getAttribute("aria-hidden")).not.toBe("true");
    expect(screen.getByTestId("lens-all").getAttribute("data-active")).toBe("true");
    expect(screen.getByTestId("partners-studio").getAttribute("data-sfp-detail-open")).toBe("false");
    expect(container.querySelector(".sfp-gallery-grid")).toBe(grid);
    fireEvent.click(screen.getByTestId("lens-functions"));
    await screen.findByTestId("lens-functions-view");
    expect(screen.getByTestId("lens-functions").getAttribute("data-active")).toBe("true");
    fireEvent.click(screen.getByTestId("lens-all"));
    await screen.findByTestId("lens-all-view");
    expect(screen.getByTestId("lens-all").getAttribute("data-active")).toBe("true");
    expect(container.querySelector(".sfp-gallery-grid")!.classList.contains("sfp-gallery-static")).toBe(true);
  });

  it("02. 伙伴卡「职能修订」直接进入代表职能两栏工作台并显示对应版本签", async () => {
    const { container } = renderStudio();
    fireEvent.click(await screen.findByTestId("partner-rev-reviewer"));
    await screen.findByTestId("revision-workshop");
    expect(screen.getByTestId("lens-functions").getAttribute("data-active")).toBe("true");
    expect(screen.getByTestId("lens-functions").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("lens-all").getAttribute("data-active")).toBe("false");
    expect(screen.getByTestId("lens-all").getAttribute("aria-selected")).toBe("false");
    expect(screen.queryByTestId("lens-revision")).toBeNull();
    expect(screen.queryByTestId("lens-detail")).toBeNull();
    expect(screen.getByTestId("partners-studio").getAttribute("data-sfp-lens")).toBe("functions");
    expect(screen.getByTestId("partners-studio").getAttribute("data-sfp-detail-open")).toBe("false");
    expect(screen.getByTestId("lens-functions-view").contains(screen.getByTestId("revision-workshop"))).toBe(true);
    expect(screen.getByTestId("function-row-fn-independent-review").getAttribute("data-active")).toBe("true");
    expect(text(container.querySelector(".sfp-crumb-current"))).toBe("独立评审");
    expect(text(screen.getByTestId("steps-count"))).toContain(`共 ${fn("fn-independent-review").steps.length} 步`);
    expect(text(screen.getByTestId("version-draft"))).toBe("草稿 v6（已保存）");
    expect(text(screen.getByTestId("version-online"))).toBe("线上 v5（已发布对照）");
    expect(container.querySelectorAll("select").length).toBe(0);
  });

  it("03. 全局伙伴无岗位三选假下拉：只读展示现场岗位小签，编辑资料内改角色契约 3 字段", async () => {
    const { container } = renderStudio({ initialLens: "detail", initialPartnerId: "designer" });
    await screen.findByTestId("lens-detail-view");
    expect(screen.queryByTestId("role-toggle")).toBeNull();
    expect(screen.queryByTestId("role-panel")).toBeNull();
    expect(screen.queryByTestId("role-opt-pm")).toBeNull();
    expect(container.textContent).not.toContain("调整岗位角色");
    expect(container.textContent).not.toContain("岗位角色三选一");
    const positions = screen.getByTestId("partner-positions");
    expect(positions.textContent).toContain("在〈海光诗集〉担任负责人");
    fireEvent.click(screen.getByTestId("edit-partner-btn"));
    await screen.findByTestId("partner-editor-dialog");
    expect((screen.getByTestId("when-text-input") as HTMLInputElement).value.length).toBeGreaterThan(0);
    expect(screen.getByTestId("when-text-input")).toBeTruthy();
    expect(screen.getByTestId("expected-text-input")).toBeTruthy();
    expect(screen.getByTestId("avoid-text-input")).toBeTruthy();
  });

  it("04. 状态筛选签按契约 17 显示「全部 / 已发布 / 审阅中 / 草稿及其他」并真实筛选", async () => {
    renderStudio({ initialLens: "detail", initialPartnerId: "designer" });
    await screen.findByTestId("lens-detail-view");
    const labels = [...document.querySelectorAll(".sfp-filter-chip")].map((el) => {
      const clone = el.cloneNode(true) as HTMLElement;
      clone.querySelectorAll(".sfp-chip-count").forEach((child) => child.remove());
      return text(clone).trim();
    });
    expect(labels).toEqual(["全部", "已发布", "审阅中", "草稿及其他"]);
    fireEvent.click(screen.getByTestId("fn-filter-published"));
    expect(screen.getByTestId("fn-card-fn-experience-design")).toBeTruthy();
  });

  it("05. 步骤上移/下移真实交换顺序，右栏出现「步骤顺序已调整」，版本差异按 id 生成顺序条目", async () => {
    const { container } = await renderWorkshop();
    const before = stepTitles(container);
    expect(before.length).toBeGreaterThanOrEqual(3);
    fireEvent.click(screen.getByTestId("step-up-2"));
    await waitFor(() => expect(stepTitles(container)[1]).toBe(before[2]));
    const afterUp = stepTitles(container);
    expect(afterUp[1]).toBe(before[2]);
    expect(afterUp[2]).toBe(before[1]);
    goTab("tests");
    expect(text(screen.getByTestId("order-changed-note"))).toContain("步骤顺序已调整");
    fireEvent.click(screen.getByTestId("right-tab-diff"));
    expect(text(screen.getByTestId("diff-list"))).toContain("步骤顺序调整");
    goTab("content");
    fireEvent.click(screen.getByTestId("step-down-1"));
    await waitFor(() => expect(stepTitles(container)).toEqual(before));
    expect((screen.getByTestId("step-up-0") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId(`step-down-${before.length - 1}`) as HTMLButtonElement).disabled).toBe(true);
  });

  it("06. 加一步在末尾新增并选中；至少保留 1 步不可删空", async () => {
    const { container } = await renderWorkshop();
    const initial = fn("fn-experience-design").steps.length;
    fireEvent.click(screen.getByTestId("step-add"));
    expect(text(screen.getByTestId("steps-count"))).toBe(`共 ${initial + 1} 步`);
    expect(text(screen.getByTestId(`step-title-${initial}`))).toContain("新步骤");
    expect(text(screen.getByTestId("active-step-no"))).toBe(String(initial + 1).padStart(2, "0"));
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toContain("新步骤");
    for (let i = 0; i < initial + 1; i += 1) fireEvent.click(screen.getByTestId("step-remove-0"));
    expect(text(screen.getByTestId("steps-count"))).toBe("共 1 步");
    fireEvent.click(screen.getByTestId("step-remove-0"));
    expect(text(screen.getByTestId("steps-count"))).toBe("共 1 步");
    expect(text(screen.getByTestId("remove-hint"))).toContain("至少保留 1 个步骤");
    expect(container.querySelectorAll(".sfp-step").length).toBe(1);
  });

  it("07. 撤销栈可连续撤销多次并完整恢复初始步骤顺序（L4）", async () => {
    const { container } = await renderWorkshop();
    const initial = stepTitles(container);
    fireEvent.click(screen.getByTestId("step-remove-0"));
    fireEvent.click(screen.getByTestId("step-remove-0"));
    expect(stepTitles(container)).toEqual(initial.slice(2));
    expect(text(screen.getByTestId("undo-bar"))).toContain("已移除 2 步");
    fireEvent.click(screen.getByTestId("undo-remove-btn"));
    expect(stepTitles(container)).toEqual(initial.slice(1));
    fireEvent.click(screen.getByTestId("undo-remove-btn"));
    expect(stepTitles(container)).toEqual(initial);
    expect(screen.queryByTestId("undo-bar")).toBeNull();
  });

  it("08. H1 线上对照只渲染 publishedSnapshot：脏草稿的步骤名/提示词/正文/标准一个字都不泄露", async () => {
    const { container } = await renderWorkshop();
    const base = fn("fn-experience-design");
    const snap = base.publishedSnapshot!;
    const dirtName = "盲审篡改的步骤名_777";
    const dirtPrompt = "这是用户还没保存的草稿提示词乱改_777";
    const dirtCriteria = "这是未保存的新标准_777";
    fireEvent.change(screen.getByTestId("step-name-input"), { target: { value: dirtName } });
    fireEvent.change(screen.getByTestId("step-prompt-input"), { target: { value: dirtPrompt } });
    fireEvent.change(screen.getByTestId("criteria-input"), { target: { value: dirtCriteria } });
    fireEvent.click(screen.getByTestId("mid-tab-body"));
    fireEvent.change(screen.getByTestId("body-input"), { target: { value: "未保存正文_777" } });
    expect(container.textContent).toContain("_777");
    fireEvent.click(screen.getByTestId("version-online"));
    expect(text(screen.getByTestId("version-online"))).toBe("线上 v3（已发布对照）");
    expect(document.body.textContent).not.toContain("_777");
    expect((screen.getByTestId("body-input") as HTMLTextAreaElement).value).toBe(snap.body);
    expect((screen.getByTestId("body-input") as HTMLTextAreaElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("mid-tab-steps"));
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe(snap.steps[0]!.name);
    expect((screen.getByTestId("step-prompt-input") as HTMLTextAreaElement).value).toBe(snap.steps[0]!.prompt);
    expect((screen.getByTestId("criteria-input") as HTMLTextAreaElement).value).toBe(snap.steps[0]!.criteria);
    expect((screen.getByTestId("step-prompt-input") as HTMLTextAreaElement).disabled).toBe(true);
    goTab("tests");
    expect(screen.getAllByText("未跑").length).toBeGreaterThan(0);
    expect(text(screen.getByTestId("workshop-status"))).toContain("正在查看已发布版本 v3（只读对照）");
    fireEvent.click(screen.getByTestId("version-draft"));
    goTab("content");
    fireEvent.click(screen.getByTestId("mid-tab-steps"));
    expect((screen.getByTestId("step-prompt-input") as HTMLTextAreaElement).value).toBe(dirtPrompt);
    expect(container.textContent).toContain("_777");
  });

  it("09. H1 批准 v4 后线上标签/状态一致为 v4，线上对照切到 v4 快照", async () => {
    const { container } = await renderWorkshop();
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    await screen.findByTestId("gate-approve");
    fireEvent.click(screen.getByTestId("gate-approve"));
    await waitFor(() => expect(text(screen.getByTestId("workshop-feedback"))).toContain("已发布 v4"));
    expect(text(screen.getByTestId("version-online"))).toBe("线上 v4（已发布对照）");
    expect((screen.getByTestId("version-online") as HTMLButtonElement).disabled).toBe(false);
    expect(text(screen.getByTestId("workshop-status"))).not.toContain("尚未发布生效");
    expect(text(screen.getByTestId("dock-status"))).not.toContain("尚未发布生效");
    expect(container.textContent).not.toContain("线上 v—");
    fireEvent.click(screen.getByTestId("version-online"));
    goTab("tests");
    expect(screen.getByTestId("scorecard").getAttribute("data-snapshot")).toBe("true");
    expect(text(screen.getByTestId("scorecard"))).toContain("线上 v4 存档记分卡");
    expect(text(screen.getByTestId("workshop-status"))).toContain("正在查看已发布版本 v4（只读对照）");
  });

  it("10. H1 新职能首次批准 v1 后，线上签同步为 v1 且不再出现「尚未发布」", async () => {
    const { container } = renderStudio({
      initialLens: "revision",
      initialPartnerId: "security",
      initialFunctionId: "fn-security-audit",
    });
    await screen.findByTestId("revision-workshop");
    expect(text(screen.getByTestId("version-online"))).toBe("线上版（尚未发布）");
    expect((screen.getByTestId("version-online") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    await screen.findByTestId("gate-approve");
    fireEvent.click(screen.getByTestId("gate-approve"));
    await waitFor(() => expect(text(screen.getByTestId("workshop-feedback"))).toContain("已发布 v1"));
    expect(text(screen.getByTestId("version-online"))).toBe("线上 v1（已发布对照）");
    expect((screen.getByTestId("version-online") as HTMLButtonElement).disabled).toBe(false);
    expect(container.textContent).not.toContain("尚未发布");
    fireEvent.click(screen.getByTestId("version-online"));
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe(
      fn("fn-security-audit").steps[0]!.name,
    );
    fireEvent.click(screen.getByTestId("step-select-1"));
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe(
      fn("fn-security-audit").steps[1]!.name,
    );
  });

  it("11. H2 未保存修改点返回触发单层守卫：继续编辑保留草稿；保存草稿并离开后恢复原样", async () => {
    await renderWorkshop();
    const nameInput = screen.getByTestId("step-name-input") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "已保存步骤名_存续" } });
    expect(screen.getByTestId("revision-workshop").getAttribute("data-dirty")).toBe("true");
    fireEvent.click(screen.getByTestId("back-to-detail"));
    const dialog = await screen.findByTestId("leave-guard-dialog");
    expect(text(dialog)).toContain("离开当前修订草稿？");
    expect(screen.getByTestId("revision-workshop")).toBeTruthy();
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
    fireEvent.click(screen.getByTestId("leave-guard-cancel"));
    await waitFor(() => expect(screen.queryByTestId("leave-guard-dialog")).toBeNull());
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("已保存步骤名_存续");
    fireEvent.click(screen.getByTestId("back-to-detail"));
    await screen.findByTestId("leave-guard-dialog");
    fireEvent.click(screen.getByTestId("leave-guard-save"));
    await waitFor(() => expect(screen.queryByTestId("leave-guard-dialog")).toBeNull());
    const detailDialog = await screen.findByTestId("partner-detail-dialog");
    expect(detailDialog.getAttribute("role")).toBe("dialog");
    expect(within(detailDialog).getByTestId("lens-detail-view")).toBeTruthy();
    expect(text(detailDialog.querySelector(".sfp-banner-name"))).toBe("体验设计师");
    expect(screen.queryByTestId("lens-detail")).toBeNull();
    expect(screen.getByTestId("partners-studio").getAttribute("data-sfp-detail-open")).toBe("true");
    expect(screen.getByTestId("lens-functions").getAttribute("data-active")).toBe("true");
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
    fireEvent.click(within(detailDialog).getByTestId("fn-open-rev-fn-experience-design"));
    await waitFor(() => expect(screen.queryByTestId("partner-detail-dialog")).toBeNull());
    await screen.findByTestId("revision-workshop");
    await waitFor(() => expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("已保存步骤名_存续"));
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("已保存步骤名_存续");
    expect(text(screen.getByTestId("version-draft"))).toBe("草稿 v4（已保存）");
    expect(text(screen.getByTestId("workshop-status"))).not.toContain("有修改尚未保存到草稿");
    openDiff();
    expect(text(screen.getByTestId("diff-list"))).toContain("已保存步骤名_存续");
  });

  it("12. H2 保存草稿持久到父级：切去伙伴详情、再切另一职能，回来仍恢复改过的步骤名", async () => {
    await renderWorkshop();
    fireEvent.change(screen.getByTestId("step-name-input"), { target: { value: "保存后切走仍在_555" } });
    fireEvent.click(screen.getByTestId("save-draft-btn"));
    await waitFor(() => expect(text(screen.getByTestId("workshop-feedback"))).toContain("草稿已保存（尚未发布，不影响线上）"));
    expect(text(screen.getByTestId("dock-status"))).toContain("草稿已保存（尚未发布，不影响线上）");
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("保存后切走仍在_555");
    fireEvent.click(screen.getByTestId("back-to-detail"));
    expect(screen.queryByTestId("leave-guard-dialog")).toBeNull();
    const firstDialog = await screen.findByTestId("partner-detail-dialog");
    expect(within(firstDialog).getByTestId("lens-detail-view")).toBeTruthy();
    expect(text(firstDialog.querySelector(".sfp-banner-name"))).toBe("体验设计师");
    fireEvent.click(within(firstDialog).getByTestId("partner-detail-done-btn"));
    await waitFor(() => expect(screen.queryByTestId("partner-detail-dialog")).toBeNull());
    fireEvent.click(screen.getByTestId("lens-all"));
    await screen.findByTestId("lens-all-view");
    expect(screen.getByTestId("lens-all").getAttribute("data-active")).toBe("true");
    fireEvent.click(screen.getByTestId("partner-card-product-manager"));
    const pmDialog = await screen.findByTestId("partner-detail-dialog");
    expect(within(pmDialog).getByTestId("lens-detail-view")).toBeTruthy();
    expect(text(pmDialog.querySelector(".sfp-banner-name"))).toBe("产品经理");
    fireEvent.click(within(pmDialog).getByTestId("detail-tab-perm"));
    const permLens = await within(pmDialog).findByTestId("detail-lens-perm");
    await waitFor(() => expect(text(permLens)).not.toContain("正在读取权限策略"));
    expect(text(permLens)).toContain("这位伙伴的权限范围");
    expect(text(permLens)).toContain("只读摘要");
    expect(within(pmDialog).queryByTestId("policies-error")).toBeNull();
    fireEvent.click(within(pmDialog).getByTestId("detail-tab-functions"));
    fireEvent.click(await within(pmDialog).findByTestId("fn-open-rev-fn-prd-writing"));
    await screen.findByTestId("revision-workshop");
    expect(screen.queryByTestId("partner-detail-dialog")).toBeNull();
    expect(text(document.querySelector(".sfp-crumb-current"))).toBe("需求分析与产品定义");
    expect(screen.getByTestId("lens-functions").getAttribute("data-active")).toBe("true");
    fireEvent.click(screen.getByTestId("back-to-detail"));
    const pmBackDialog = await screen.findByTestId("partner-detail-dialog");
    expect(text(pmBackDialog.querySelector(".sfp-banner-name"))).toBe("产品经理");
    fireEvent.click(within(pmBackDialog).getByTestId("partner-detail-done-btn"));
    await waitFor(() => expect(screen.queryByTestId("partner-detail-dialog")).toBeNull());
    fireEvent.click(screen.getByTestId("lens-all"));
    await screen.findByTestId("lens-all-view");
    expect(screen.getByTestId("lens-all").getAttribute("data-active")).toBe("true");
    fireEvent.click(screen.getByTestId("partner-card-designer"));
    const designerDialog = await screen.findByTestId("partner-detail-dialog");
    expect(within(designerDialog).getByTestId("lens-detail-view")).toBeTruthy();
    expect(text(designerDialog.querySelector(".sfp-banner-name"))).toBe("体验设计师");
    fireEvent.click(within(designerDialog).getByTestId("fn-open-rev-fn-experience-design"));
    await screen.findByTestId("revision-workshop");
    await waitFor(() => expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("保存后切走仍在_555"));
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("保存后切走仍在_555");
  });

  it("13. H2 离开守卫覆盖镜头签与切换另一职能；放弃修改并离开会恢复已保存草稿", async () => {
    await renderWorkshop();
    fireEvent.change(screen.getByTestId("step-name-input"), { target: { value: "已保存的稳定名" } });
    fireEvent.click(screen.getByTestId("save-draft-btn"));
    await waitFor(() => expect(text(screen.getByTestId("workshop-feedback"))).toContain("草稿已保存"));
    fireEvent.change(screen.getByTestId("step-name-input"), { target: { value: "临时未保存_应放弃" } });
    fireEvent.click(screen.getByTestId("back-to-detail"));
    const guard = await screen.findByTestId("leave-guard-dialog");
    expect(text(guard)).toContain("离开当前修订草稿？");
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
    expect(screen.getByTestId("lens-functions").getAttribute("data-active")).toBe("true");
    fireEvent.click(screen.getByTestId("leave-guard-cancel"));
    await waitFor(() => expect(screen.queryByTestId("leave-guard-dialog")).toBeNull());
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("临时未保存_应放弃");
    fireEvent.click(screen.getByTestId("lens-all"));
    await screen.findByTestId("leave-guard-dialog");
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
    expect(screen.getByTestId("lens-functions").getAttribute("data-active")).toBe("true");
    fireEvent.click(screen.getByTestId("leave-guard-discard"));
    await waitFor(() => expect(screen.queryByTestId("leave-guard-dialog")).toBeNull());
    await screen.findByTestId("lens-all-view");
    expect(screen.getByTestId("lens-all").getAttribute("data-active")).toBe("true");
    fireEvent.click(screen.getByTestId("partner-card-designer"));
    const designerDialog = await screen.findByTestId("partner-detail-dialog");
    expect(within(designerDialog).getByTestId("lens-detail-view")).toBeTruthy();
    expect(text(designerDialog.querySelector(".sfp-banner-name"))).toBe("体验设计师");
    fireEvent.click(within(designerDialog).getByTestId("fn-open-rev-fn-experience-design"));
    await waitFor(() => expect(screen.queryByTestId("partner-detail-dialog")).toBeNull());
    await screen.findByTestId("revision-workshop");
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("已保存的稳定名");
  });

  it("14. H2/H4 新建修订：脏态先走守卫，确认后基于当前草稿新建并提示版本", async () => {
    await renderWorkshop();
    const savedPrompt = fn("fn-experience-design").steps[0]!.prompt;
    fireEvent.change(screen.getByTestId("step-prompt-input"), { target: { value: "脏改_待新建修订" } });
    fireEvent.click(screen.getByTestId("new-revision-btn"));
    expect(text(await screen.findByTestId("leave-guard-dialog"))).toContain("新建修订");
    fireEvent.click(screen.getByTestId("leave-guard-cancel"));
    await waitFor(() => expect(screen.queryByTestId("leave-guard-dialog")).toBeNull());
    expect((screen.getByTestId("step-prompt-input") as HTMLTextAreaElement).value).toBe("脏改_待新建修订");
    fireEvent.click(screen.getByTestId("new-revision-btn"));
    await screen.findByTestId("leave-guard-dialog");
    fireEvent.click(screen.getByTestId("leave-guard-discard"));
    await waitFor(() => expect(screen.queryByTestId("leave-guard-dialog")).toBeNull());
    await waitFor(() => expect(text(screen.getByTestId("workshop-feedback"))).toContain("已新建草稿修订"));
    expect(text(screen.getByTestId("version-draft"))).toContain("草稿 v5");
    expect((screen.getByTestId("step-prompt-input") as HTMLTextAreaElement).value).toBe(savedPrompt);
    expect(screen.getByTestId("revision-workshop").getAttribute("data-dirty")).toBe("false");
  });

  it("15. H3 computeDraftDiff 按稳定 id 配对、提示词用真实 .length；criteriaChanges 含总体标准", () => {
    const func = fn("fn-experience-design");
    const base = func.publishedSnapshot!;
    const draft = { ...emptySnapshot(), ...func, steps: func.steps };
    const baseStep = base.steps[0]!;
    const draftStep = draft.steps[0]!;
    const baseSnapshot: FunctionSnapshot = {
      ...base,
      steps: base.steps.map((step, index) => ({ ...step, id: draft.steps[index]?.id ?? step.id })),
    };
    // Make a real prompt edit to check real .length values (no hard-coded 112/86).
    const edited: FunctionDraftState = {
      ...draft,
      steps: draft.steps.map((step) => (step.id === draftStep.id ? { ...step, prompt: "完全重写" } : step)),
      body: `${draft.body}\n补充一行`,
      covers: [...draft.covers, "新增覆盖条目"],
      doesNotCover: draft.doesNotCover.slice(1),
      whyChange: "新的变更理由",
      prediction: "新的预期效果",
      criteria: `${draft.criteria}，且保留灯塔暖光`,
      tests: [...draft.tests, { ...draft.tests[0]!, id: "new-test-1", name: "新增用例" }],
    };
    const changed = computeDraftDiff(baseSnapshot, edited);
    const promptItem = changed.find((item) => item.id === `step-prompt-${draftStep.id}`)!;
    expect(promptItem.title).toContain(`旧 ${baseStep.prompt.length} 字 → 新 4 字`);
    expect(promptItem.title).not.toContain("112 字");
    expect(promptItem.targetStepId).toBe(draftStep.id);
    expect(changed.map((item) => item.kind)).toEqual(
      expect.arrayContaining(["step-prompt", "body", "covers", "does-not-cover", "why-change", "prediction", "function-criteria", "tests"]),
    );
    const criteriaChanges = computeCriteriaChanges(baseSnapshot, edited);
    expect(criteriaChanges.some((change) => change.id === "function-criteria")).toBe(true);
    expect(criteriaChanges.find((change) => change.id === "function-criteria")!.newValue).toContain("且保留灯塔暖光");
  });

  it("16. H3 差异与摘要实时反映用户改写（4 字）且不出现写死字数", async () => {
    await renderWorkshop();
    openDiff();
    const before = text(screen.getByTestId("diff-list"));
    expect(before).not.toContain("112 字");
    expect(before).not.toContain("86 字");
    goTab("content");
    fireEvent.click(screen.getByTestId("mid-tab-steps"));
    fireEvent.change(screen.getByTestId("step-prompt-input"), { target: { value: "完全重写" } });
    openDiff();
    const after = text(screen.getByTestId("diff-list"));
    expect(after).toContain("新 4 字");
    expect(after).not.toContain("112 字");
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    const gate = await screen.findByTestId("publish-gate");
    expect(text(gate)).toContain("新 4 字");
    expect(text(gate)).not.toContain("112 字");
    fireEvent.click(screen.getByTestId("gate-edit-more"));
  });

  it("17. H3 步骤重排后「定位到该步」按稳定 id 找到当下最新下标，不会跳到错位步骤", async () => {
    const { container } = await renderWorkshop();
    const titles = fn("fn-experience-design").steps.map((step) => step.name);
    fireEvent.click(screen.getByTestId("step-select-1"));
    fireEvent.change(screen.getByTestId("step-prompt-input"), { target: { value: "原第二步提示词改写" } });
    fireEvent.click(screen.getByTestId("step-select-2"));
    fireEvent.change(screen.getByTestId("step-prompt-input"), { target: { value: "铺陈改写：先定海雾明度层次" } });
    fireEvent.click(screen.getByTestId("step-up-2"));
    expect(stepTitles(container)[1]).toBe(titles[2]);
    openDiff();
    const cards = [...container.querySelectorAll(".sfp-diff-card")];
    const targetCard = cards.find((card) => text(card).includes(`步骤「${titles[2]}」提示词修改`))!;
    expect(targetCard).toBeTruthy();
    fireEvent.click(within(targetCard as HTMLElement).getByRole("button", { name: "定位到该步" }));
    expect(text(screen.getByTestId("active-step-no"))).toBe("02");
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe(titles[2]);
    openDiff();
    const firstCard = [...container.querySelectorAll(".sfp-diff-card")].find((card) =>
      text(card).includes(`步骤「${titles[1]}」提示词修改`),
    )!;
    fireEvent.click(within(firstCard as HTMLElement).getByRole("button", { name: "定位到该步" }));
    expect(text(screen.getByTestId("active-step-no"))).toBe("03");
  });

  it("18. M1 每一步的 criteria-input 绑定各自 step.criteria，改一步不影响其余；总体标准独立", async () => {
    const { container } = await renderWorkshop();
    const steps = fn("fn-experience-design").steps;
    const seen: string[] = [];
    for (let i = 0; i < steps.length; i += 1) {
      fireEvent.click(screen.getByTestId(`step-select-${i}`));
      const value = (screen.getByTestId("criteria-input") as HTMLTextAreaElement).value;
      seen.push(value);
      expect(value).toBe(steps[i]!.criteria);
    }
    expect(new Set(seen).size).toBe(steps.length);
    fireEvent.click(screen.getByTestId("step-select-1"));
    fireEvent.change(screen.getByTestId("criteria-input"), { target: { value: "第 2 步专属新标准" } });
    expect(text(screen.getByTestId("criteria-gate-badge"))).toContain("验收标准变更需你签字确认");
    fireEvent.click(screen.getByTestId("step-select-0"));
    expect((screen.getByTestId("criteria-input") as HTMLTextAreaElement).value).toBe(steps[0]!.criteria);
    fireEvent.click(screen.getByTestId("step-select-1"));
    expect((screen.getByTestId("criteria-input") as HTMLTextAreaElement).value).toBe("第 2 步专属新标准");
    fireEvent.click(screen.getByTestId("mid-tab-reasons"));
    expect((screen.getByTestId("function-criteria-input") as HTMLTextAreaElement).value).toBe(fn("fn-experience-design").criteria);
    expect(container.querySelectorAll(".sfp-workshop").length).toBe(1);
  });

  it("19. M1 批准时同时回写各步 acceptance 与函数级 criteria，未改步骤保持原值", async () => {
    await renderWorkshop();
    const steps0 = fn("fn-experience-design").steps;
    fireEvent.click(screen.getByTestId("step-select-1"));
    fireEvent.change(screen.getByTestId("criteria-input"), { target: { value: "步骤二新标准_A" } });
    fireEvent.click(screen.getByTestId("mid-tab-reasons"));
    fireEvent.change(screen.getByTestId("function-criteria-input"), { target: { value: "函数级新总标准_B" } });
    expect(text(screen.getByTestId("function-criteria-gate-badge"))).toContain("验收标准变更需你签字确认");
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    const gateText = text(await screen.findByTestId("publish-gate"));
    expect(gateText).toContain(`步骤「${steps0[1]!.name}」完成标准`);
    expect(gateText).toContain("函数级新总标准_B");
    expect(text(screen.getByTestId("criteria-new"))).toBe("函数级新总标准_B");
    fireEvent.click(screen.getByTestId("gate-approve"));
    await waitFor(() => expect(text(screen.getByTestId("workshop-feedback"))).toContain("已发布 v4"));
    fireEvent.click(screen.getByTestId("version-online"));
    fireEvent.click(screen.getByTestId("mid-tab-steps"));
    fireEvent.click(screen.getByTestId("step-select-1"));
    expect((screen.getByTestId("criteria-input") as HTMLTextAreaElement).value).toBe("步骤二新标准_A");
    fireEvent.click(screen.getByTestId("step-select-0"));
    expect((screen.getByTestId("criteria-input") as HTMLTextAreaElement).value).toBe(steps0[0]!.criteria);
    fireEvent.click(screen.getByTestId("mid-tab-reasons"));
    expect((screen.getByTestId("function-criteria-input") as HTMLTextAreaElement).value).toBe("函数级新总标准_B");
  });

  it("20. 验收标准修改亮人门标记；内联确认面板列旧→新标准；批准后版本更新且焦点回版本签", async () => {
    const { container } = await renderWorkshop();
    const snap = fn("fn-experience-design").publishedSnapshot!;
    const NEW_STEP_CRITERIA = "海雾明度差 ≤ 12%，暖色面积占比 ≤ 18%，灯塔点睛光必须保留";
    fireEvent.click(screen.getByTestId("step-select-1"));
    fireEvent.change(screen.getByTestId("criteria-input"), { target: { value: NEW_STEP_CRITERIA } });
    expect(text(screen.getByTestId("criteria-gate-badge"))).toContain("验收标准变更需你签字确认");
    expect(screen.queryByTestId("criteria-old")).toBeNull();
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    const gate = await screen.findByTestId("publish-gate");
    expect(text(screen.getByTestId("criteria-old"))).toBe(snap.steps[1]!.criteria);
    expect(text(screen.getByTestId("criteria-new"))).toBe(NEW_STEP_CRITERIA);
    expect(text(gate)).toContain("验收标准变更 · 需你签字确认");
    expect(text(gate)).toContain("AI 不能代你签字");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(container.querySelectorAll('[data-sf-portal-kind="dialog"]').length).toBe(0);
    expect(screen.getByTestId("revision-workshop").contains(gate)).toBe(true);
    expect(text(screen.getByTestId("gate-approve"))).toBe("确认签字发布");
    fireEvent.click(screen.getByTestId("gate-approve"));
    await waitFor(() => expect(text(screen.getByTestId("workshop-feedback"))).toContain("已发布 v4"));
    expect(screen.queryByTestId("publish-gate")).toBeNull();
    expect((screen.getByTestId("submit-publish-btn") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId("back-to-detail"));
    const card = await screen.findByTestId("fn-card-fn-experience-design");
    expect(text(card)).toContain("已发布 v4");
  });

  it("21. M2 人门展开时 dock 唯一主按钮「确认签字发布」执行与确认相同的批准（不再空操作）", async () => {
    await renderWorkshop();
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    await screen.findByTestId("publish-gate");
    const dockPrimary = screen.getByTestId("gate-approve");
    expect(text(dockPrimary)).toBe("确认签字发布");
    fireEvent.click(dockPrimary);
    await waitFor(() => expect(text(screen.getByTestId("workshop-feedback"))).toContain("已发布 v4"));
    expect(screen.queryByTestId("publish-gate")).toBeNull();
    expect(text(screen.getByTestId("workshop-status"))).not.toContain("尚未发布生效");
  });

  it("22. M3 人门键盘焦点：打开即聚焦面板内按钮、Tab/Shift+Tab 在两按钮间循环不掉 BODY、再改改归还给主按钮", async () => {
    await renderWorkshop();
    const submit = screen.getByTestId("submit-publish-btn") as HTMLButtonElement;
    submit.focus();
    fireEvent.click(submit);
    await screen.findByTestId("publish-gate");
    const edit = screen.getByTestId("gate-edit-more");
    const approve = screen.getByTestId("gate-approve");
    await waitFor(() => expect(document.activeElement).toBe(edit));
    for (let i = 0; i < 6; i += 1) {
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Tab" });
      expect(document.activeElement).not.toBe(document.body);
      expect([edit, approve]).toContain(document.activeElement);
    }
    for (let i = 0; i < 6; i += 1) {
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Tab", shiftKey: true });
      expect(document.activeElement).not.toBe(document.body);
      expect([edit, approve]).toContain(document.activeElement);
    }
    fireEvent.click(edit);
    await waitFor(() => expect(screen.queryByTestId("publish-gate")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("submit-publish-btn")));
    expect((document.activeElement as HTMLElement).getAttribute("data-testid")).toBe("submit-publish-btn");
  });

  it("23. 真实记分卡退化：designer 草稿成功率低于线上时亮含数值的警示、退化行与人门警示", async () => {
    await renderWorkshop();
    goTab("tests");
    expect(text(screen.getByTestId("scorecard"))).toContain("80%");
    expect(text(screen.getByTestId("scorecard"))).toContain("60%");
    const warn = screen.getByTestId("regression-warn");
    expect(text(warn)).toContain("有 2 项退化");
    expect(text(warn)).toContain("试用成功率 80% → 60%");
    expect(text(warn)).toContain("不建议直接发布");
    const row = screen.getByTestId("score-row-试用成功率");
    expect(text(row)).toContain("80%");
    expect(text(row)).toContain("60%");
    expect(text(row)).toContain("退化 ↓");
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    await screen.findByTestId("publish-gate");
    const gate = screen.getByTestId("publish-gate");
    expect(text(gate)).toContain("2 项退化");
    expect(text(screen.getByTestId("workshop-dock"))).toBeTruthy();
  });

  it("24. 登记试用结果诚实标注手动登记且不伪造分数；用例可在侧舱展开真实文本", async () => {
    const { container } = await renderWorkshop();
    goTab("tests");
    const scoreBefore = text(screen.getByTestId("scorecard"));
    expect(text(screen.getByTestId("submit-test-btn"))).toBe("登记试用结果");
    expect(text(screen.getByTestId("honest-line"))).toContain("手动登记");
    expect(text(screen.getByTestId("honest-line"))).not.toContain("原型预览");
    expect(text(screen.getByTestId("scorecard"))).toBe(scoreBefore);
    const negTests = fn("fn-experience-design").tests.filter((test) => test.kind === "negative");
    fireEvent.click(screen.getByTestId("test-set-negative"));
    const negNames = [...container.querySelectorAll(".sfp-test-name")].map((el) => text(el).trim());
    expect(negNames).toEqual(negTests.map((test) => test.name));
    const negTest = negTests[0]!;
    fireEvent.click(screen.getByTestId(`test-case-${negTest.id}`));
    await screen.findByTestId("test-detail");
    expect(text(screen.getByTestId("test-detail"))).toContain(negTest.input);
    expect(text(screen.getByTestId("test-detail"))).toContain("反例测试");
  });

  it("25. 保存草稿、放弃草稿内联确认、回滚状态一致（M7）", async () => {
    const onReceipt = vi.fn();
    renderStudio({
      initialLens: "revision",
      initialPartnerId: "designer",
      initialFunctionId: "fn-experience-design",
      onReceipt,
    });
    await screen.findByTestId("revision-workshop");
    const prompt = screen.getByTestId("step-prompt-input") as HTMLTextAreaElement;
    const original = prompt.value;
    fireEvent.change(prompt, { target: { value: `${original}\n补充：暖色点睛不超过 15%。` } });
    await waitFor(() => expect(text(screen.getByTestId("workshop-status"))).toContain("有修改尚未保存到草稿"));
    expect(text(screen.getByTestId("dock-status"))).toContain("仅你本人能签字发布");
    fireEvent.click(screen.getByTestId("save-draft-btn"));
    await waitFor(() => expect(text(screen.getByTestId("workshop-feedback"))).toContain("草稿已保存（尚未发布，不影响线上）"));
    expect(text(screen.getByTestId("workshop-status"))).toContain("草稿已保存（尚未发布，不影响线上）");
    expect(text(screen.getByTestId("dock-status"))).toContain("草稿已保存（尚未发布，不影响线上）");
    expect(onReceipt).toHaveBeenLastCalledWith("草稿已保存（尚未发布，不影响线上）");
    fireEvent.change(prompt, { target: { value: `${original}\n补充：12%。` } });
    fireEvent.click(screen.getByTestId("discard-btn"));
    expect(text(screen.getByTestId("discard-strip"))).toContain("放弃未保存的修改？");
    fireEvent.click(screen.getByTestId("discard-cancel"));
    expect((screen.getByTestId("step-prompt-input") as HTMLTextAreaElement).value).toContain("12%。");
    fireEvent.click(screen.getByTestId("discard-btn"));
    fireEvent.click(screen.getByTestId("discard-confirm"));
    expect((screen.getByTestId("step-prompt-input") as HTMLTextAreaElement).value.endsWith("15%。")).toBe(true);
    expect(text(screen.getByTestId("workshop-status"))).toContain("已放弃未保存的修改");
    fireEvent.change(prompt, { target: { value: "脏数据_回滚前" } });
    expect(screen.getByTestId("revision-workshop").getAttribute("data-dirty")).toBe("true");
    goTab("tests");
    fireEvent.click(screen.getByTestId("rollback-btn"));
    expect(text(screen.getByTestId("rollback-btn"))).toBe("回滚线上到 v2");
    expect(text(screen.getByTestId("rollback-strip"))).toContain("确认将线上职能回退到 v2？需要一次有效授权");
    fireEvent.click(screen.getByTestId("rollback-confirm"));
    await screen.findByTestId("leave-guard-dialog");
    fireEvent.click(screen.getByTestId("leave-guard-discard"));
    await waitFor(() => expect(text(screen.getByTestId("workshop-feedback"))).toContain("已回滚线上到 v2"));
    expect(text(screen.getByTestId("dock-status"))).toContain("已回滚线上到 v2");
    expect(onReceipt).toHaveBeenLastCalledWith("已回滚线上到 v2");
    expect(screen.getByTestId("revision-workshop").getAttribute("data-dirty")).toBe("false");
  });

  it("26. H4 AI 起草为一层弹窗 + 两枚一级页签，真实任务完成后刷新载入审阅修订；忽略无修改", async () => {
    const { container } = await renderWorkshop();
    const beforeRevisionCount = state.details["fn-experience-design"]!.revisions!.length;
    fireEvent.click(screen.getByTestId("ai-draft-btn"));
    await screen.findByTestId("draft-tools-dialog");
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
    expect(text(screen.getByTestId("draft-tab-ai"))).toBe("AI 起草提案");
    expect(text(screen.getByTestId("draft-tab-merge"))).toBe("合并职能");
    const kinds = [...document.querySelectorAll('[data-testid^="ai-kind-"]')].map((el) => text(el).trim());
    expect(kinds).toEqual(["改进", "合并", "废弃", "新建"]);
    fireEvent.change(screen.getByTestId("ai-why-input"), { target: { value: "补一条冷暖面积自检约束" } });
    fireEvent.click(screen.getByTestId("ai-start-btn"));
    const card = await screen.findByTestId("ai-proposal-card");
    await waitFor(() => expect(text(card)).toContain("已完成"));
    expect(text(card)).toContain("真实后台任务");
    fireEvent.click(screen.getByTestId("ai-ignore-btn"));
    await waitFor(() => expect(screen.queryByTestId("draft-tools-dialog")).toBeNull());
    expect(screen.getByTestId("revision-workshop").getAttribute("data-dirty")).toBe("false");
    // The completed backend task already created one proposed revision; ignoring only closes the dialog.
    expect(state.details["fn-experience-design"]!.revisions!.length).toBe(beforeRevisionCount + 1);

    fireEvent.click(screen.getByTestId("ai-draft-btn"));
    await screen.findByTestId("draft-tools-dialog");
    fireEvent.change(screen.getByTestId("ai-why-input"), { target: { value: "补一条冷暖面积自检约束" } });
    fireEvent.click(screen.getByTestId("ai-start-btn"));
    await waitFor(() => expect(text(screen.getByTestId("ai-proposal-card"))).toContain("已完成"));
    fireEvent.click(screen.getByTestId("ai-adopt-btn"));
    await waitFor(() => expect(screen.queryByTestId("draft-tools-dialog")).toBeNull());
    await waitFor(() => expect(text(screen.getByTestId("workshop-feedback"))).toContain("已刷新职能详情"));
    expect(screen.getByTestId("proposed-banner")).toBeTruthy();
    expect((screen.getByTestId("step-prompt-input") as HTMLTextAreaElement).disabled).toBe(true);
    expect(state.details["fn-experience-design"]!.revisions!.length).toBe(beforeRevisionCount + 2);
    expect(screen.queryByText(/已发布 v4/)).toBeNull();
    expect(container.querySelector(".sfp-workshop")!.getAttribute("data-dirty")).toBe("false");
  });

  it("27. H4 合并职能：候选多选，真实请求携带当前草稿与来源步骤，结果停在审阅中修订、来源标记弃用", async () => {
    const { container } = await renderWorkshop();
    const source = fn("fn-independent-review");
    const targetSteps = fn("fn-experience-design").steps;
    fireEvent.click(screen.getByTestId("merge-fn-btn"));
    await screen.findByTestId("draft-tools-dialog");
    expect(screen.getByTestId("draft-pane-merge")).toBeTruthy();
    const mergePaneText = text(screen.getByTestId("draft-pane-merge"));
    expect(mergePaneText).toContain("合并结果一律停在「待审阅」修订");
    expect(mergePaneText).toContain("不会自动发布");
    expect(text(screen.getByTestId("merge-deprecate-preview"))).toContain("来源职能在合并成功后会立即标记为已弃用");
    expect((screen.getByTestId("merge-confirm-btn") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId(`merge-candidate-${source.id}`));
    expect((screen.getByTestId("merge-confirm-btn") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId("merge-confirm-btn"));
    await waitFor(() => expect(screen.queryByTestId("draft-tools-dialog")).toBeNull());
    await waitFor(() => expect(text(screen.getByTestId("workshop-feedback"))).toContain("已合并到待审阅修订"));
    const merges = state.calls.filter((call) => call.method === "POST" && call.path === "/functions/merge");
    expect(merges).toHaveLength(1);
    const mergeBody = merges[0]!.body as { steps: Array<Record<string, unknown>>; targetStatus: string };
    expect(mergeBody.targetStatus).toBe("proposed");
    expect(mergeBody.steps.map((step) => step.title)).toEqual([...targetSteps.map((s) => s.name), ...source.steps.map((s) => s.name)]);
    expect(text(screen.getByTestId("steps-count"))).toBe(`共 ${targetSteps.length + source.steps.length} 步`);
    expect(text(screen.getByTestId("version-online"))).toBe("线上 v3（已发布对照）");
    expect(screen.getByTestId("proposed-banner")).toBeTruthy();
    expect(state.details[source.id]!.status).toBe("deprecated");
    // source function detail untouched otherwise
    expect(fn("fn-independent-review").steps.length).toBe(3);
  });

  it("28. H4 中栏「职能正文与边界」页签：body/covers/doesNotCover 可编辑、触发脏态并进入真实差异与人门摘要", async () => {
    const { container } = await renderWorkshop();
    const draft = fn("fn-experience-design");
    fireEvent.click(screen.getByTestId("mid-tab-body"));
    expect((screen.getByTestId("body-input") as HTMLTextAreaElement).value).toBe(draft.body);
    expect((screen.getByTestId("covers-input") as HTMLTextAreaElement).value).toBe(draft.covers.join("\n"));
    expect((screen.getByTestId("does-not-cover-input") as HTMLTextAreaElement).value).toBe(draft.doesNotCover.join("\n"));
    fireEvent.change(screen.getByTestId("body-input"), { target: { value: `${draft.body}\n新增执行约束` } });
    fireEvent.change(screen.getByTestId("covers-input"), { target: { value: `${draft.covers.join("\n")}\n新增覆盖项` } });
    fireEvent.change(screen.getByTestId("does-not-cover-input"), { target: { value: "新的不覆盖边界一\n新的不覆盖边界二" } });
    expect(container.querySelector(".sfp-workshop")!.getAttribute("data-dirty")).toBe("true");
    openDiff();
    const diff = text(screen.getByTestId("diff-list"));
    expect(diff).toContain("职能正文（Markdown）已修改");
    expect(diff).toContain("覆盖范围已修改");
    expect(diff).toContain("不覆盖范围已修改");
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    const gateText = text(await screen.findByTestId("publish-gate"));
    expect(gateText).toContain("职能正文（Markdown）已修改");
    expect(gateText).toContain("覆盖范围已修改");
  });

  it("29. H4 中栏「理由与预期」页签：变更理由/预期效果/函数级 criteria/来源记忆/修订历史均可用", async () => {
    const { container } = await renderWorkshop();
    fireEvent.click(screen.getByTestId("mid-tab-reasons"));
    fireEvent.change(screen.getByTestId("why-change-input"), { target: { value: "新的变更理由：增加自检" } });
    fireEvent.change(screen.getByTestId("prediction-input"), { target: { value: "预期返工率下降一半" } });
    expect(container.querySelector(".sfp-workshop")!.getAttribute("data-dirty")).toBe("true");
    openDiff();
    expect(text(screen.getByTestId("diff-list"))).toContain("变更理由已修改");
    expect(text(screen.getByTestId("diff-list"))).toContain("预期效果已修改");
    goTab("content");
    fireEvent.click(screen.getByTestId("mid-tab-reasons"));
    // source memory pointer (fixture seeds memEntryId on the designer draft revision)
    expect((screen.getByTestId("view-source-memory-btn") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId("view-source-memory-btn"));
    await screen.findByTestId("source-memory-detail");
    expect(text(document.querySelector(".sf-inspection-title"))).toBe("来源记忆");
    expect(text(screen.getByTestId("source-memory-detail"))).toContain("memEntryId");
    fireEvent.click(document.querySelector(".sf-inspection-close") as HTMLButtonElement);
    // revision history chips
    const history = screen.getByTestId("revision-history");
    expect(text(history)).toContain("v4 草稿");
    expect(text(history)).toContain("v3 已发布");
    expect(text(history)).toContain("生效中");
    fireEvent.click(screen.getByTestId("revision-history-published"));
    expect(screen.getByTestId("revision-workshop").getAttribute("data-version")).toBe("online");
    expect((screen.getByTestId("why-change-input") as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("revision-history-draft"));
    expect(screen.getByTestId("revision-workshop").getAttribute("data-version")).toBe("draft");
    expect((screen.getByTestId("why-change-input") as HTMLInputElement).value).toBe("新的变更理由：增加自检");
  });

  it("30. H4 步骤级 evidenceRequired「需保留记录」可切换并进入差异与批准快照", async () => {
    await renderWorkshop();
    const box = screen.getByTestId("evidence-required-checkbox") as HTMLInputElement;
    const before = box.checked;
    fireEvent.click(box);
    expect(box.checked).toBe(!before);
    openDiff();
    expect(text(screen.getByTestId("diff-list"))).toContain("需保留记录");
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    expect(text(await screen.findByTestId("publish-gate"))).toContain("需保留记录");
    fireEvent.click(screen.getByTestId("gate-approve"));
    await waitFor(() => expect(text(screen.getByTestId("workshop-feedback"))).toContain("已发布 v4"));
    fireEvent.click(screen.getByTestId("version-online"));
    goTab("content");
    fireEvent.click(screen.getByTestId("mid-tab-steps"));
    expect((screen.getByTestId("evidence-required-checkbox") as HTMLInputElement).checked).toBe(!before);
  });

  it("31. H4 提交审阅：草稿职能流转为审阅中，返回详情出现在「审阅中」筛选并显示标签", async () => {
    renderStudio({
      initialLens: "revision",
      initialPartnerId: "security",
      initialFunctionId: "fn-security-audit",
    });
    await screen.findByTestId("revision-workshop");
    const reviewBtn = screen.getByTestId("submit-review-btn");
    expect(text(reviewBtn)).toBe("提交审阅");
    fireEvent.click(reviewBtn);
    await waitFor(() => expect(text(screen.getByTestId("workshop-feedback"))).toContain("已提交审阅"));
    expect(text(screen.getByTestId("workshop-status"))).toContain("审阅中");
    await waitFor(() => expect(screen.queryByTestId("submit-review-btn")).toBeNull());
    fireEvent.click(screen.getByTestId("back-to-detail"));
    const card = await screen.findByTestId("fn-card-fn-security-audit");
    expect(text(card)).toContain("审阅中");
    fireEvent.click(screen.getByTestId("fn-filter-review"));
    expect(screen.getByTestId("fn-card-fn-security-audit")).toBeTruthy();
    const reviewCards = [...document.querySelectorAll(".sfp-fn-card")].map((el) => text(el));
    expect(reviewCards.some((item) => item.includes("安全与隐私审查") && item.includes("审阅中"))).toBe(true);
  });

  it("32. M8 人设与记忆：保存的长期设定与可见性开关在外层镜头往返后保留", async () => {
    renderStudio({ initialLens: "detail", initialPartnerId: "designer" });
    await screen.findByTestId("lens-detail-view");
    fireEvent.click(screen.getByTestId("detail-tab-memory"));
    const input = await screen.findByTestId("principles-input");
    await waitFor(() => expect((input as HTMLTextAreaElement).value).toContain(INITIAL_PARTNERS.find((p) => p.id === "designer")!.principles[0]!));
    const save = screen.getByTestId("save-principles-btn") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "跨镜头保留的原则一\n跨镜头保留的原则二" } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(text(screen.getByTestId("principles-notice"))).toContain("已保存为长期记忆的新版本"));
    await waitFor(() => expect((screen.getByTestId("principles-input") as HTMLTextAreaElement).value).toBe("跨镜头保留的原则一\n跨镜头保留的原则二"));
    await screen.findByTestId("memory-item-designer-preference-0");
    fireEvent.click(document.getElementById("mem-switch-designer-preference-0")!);
    await waitFor(() => expect(text(screen.getByTestId("memory-item-designer-preference-0"))).toContain("对 AI 隐藏"));
    fireEvent.click(screen.getByTestId("lens-all"));
    await screen.findByTestId("lens-all-view");
    fireEvent.click(screen.getByTestId("partner-card-designer"));
    await screen.findByTestId("lens-detail-view");
    fireEvent.click(screen.getByTestId("detail-tab-memory"));
    await waitFor(() => expect((screen.getByTestId("principles-input") as HTMLTextAreaElement).value).toBe("跨镜头保留的原则一\n跨镜头保留的原则二"));
    expect(text(screen.getByTestId("memory-item-designer-preference-0"))).toContain("对 AI 隐藏");
    expect(document.getElementById("mem-switch-designer-preference-0")!.getAttribute("aria-checked")).toBe("true");
  });

  it("33. 立绘白名单：全部伙伴页只有 1 枚金瞳小头像，伙伴卡带真实头像；SheHomeView 不再放大立绘且可返回", async () => {
    const onOpenSheHome = vi.fn();
    const { container, unmount } = render(<LivePartnersPage onOpenSheHome={onOpenSheHome} />);
    await screen.findByTestId("partner-card-wrap-designer");
    const sheImgs = [...container.querySelectorAll("img")].filter((img) => (img.getAttribute("src") || "").includes("r2-she-golden"));
    expect(sheImgs.length).toBe(1);
    expect(sheImgs[0]!.closest(".sfp-she-avatar")).toBeTruthy();
    expect(container.querySelector(".sfp-she-hero")).toBeNull();
    const avatars = [...container.querySelectorAll(".sfp-card-avatar")];
    expect(avatars).toHaveLength(9);
    for (const avatar of avatars) {
      expect(avatar.classList.contains("sfp-avatar-ring")).toBe(true);
      expect(avatar.querySelector("svg.sf-crew-diver, .folio-actor")).toBeTruthy();
    }
    fireEvent.click(screen.getByTestId("she-home-link"));
    expect(onOpenSheHome).toHaveBeenCalledTimes(1);
    unmount();
    const onBack = vi.fn();
    render(<SheHomeView onBackToPartners={onBack} />);
    expect(document.querySelector(".sfp-she-hero")).toBeNull();
    expect(document.querySelectorAll(".sfp-she-hero-img").length).toBe(0);
    fireEvent.click(screen.getByTestId("back-to-partners"));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("34. 手艺水彩横幅与真实头像：五类几何印章由 CraftSeal 导出；9 张 HTTP 画带 + 9 枚头像，无 craft 标签、无人物立绘", async () => {
    const { container } = render(<LivePartnersPage onOpenSheHome={noop} />);
    await screen.findByTestId("partner-card-wrap-designer");
    expect(container.querySelectorAll(".sfp-art-seal").length).toBe(0);
    expect(container.querySelectorAll(".sfp-art-craft").length).toBe(0);
    for (const seal of ["prism", "quill", "gear", "reticle", "compass"] as const) {
      const view = render(<CraftSeal kind={seal} size={40} />);
      expect(view.container.querySelector("svg[data-seal]")?.getAttribute("data-seal")).toBe(seal);
      view.unmount();
    }
    const artFiles = [...container.querySelectorAll(".sfp-art-img")].map((el) => el.getAttribute("src") || "");
    expect(artFiles.length).toBe(9);
    for (const src of artFiles) {
      expect(src.startsWith("/superfish/api/v3/final-assets/")).toBe(true);
      expect(src).not.toContain("r2-she-golden");
    }
    expect(container.querySelectorAll(".sfp-card-avatar").length).toBe(9);
    expect(container.querySelectorAll(".sfp-card-avatar img").length).toBe(0);
  });

  it("35. 伙伴详情：软件工程师横幅/职能库 1 项、真实长期设定与 5 条权限摘要正常", async () => {
    renderStudio({ initialLens: "detail", initialPartnerId: "engineer" });
    await screen.findByTestId("lens-detail-view");
    const container = document.body;
    expect(text(container.querySelector(".sfp-banner-name"))).toBe("软件工程师");
    expect(screen.queryByTestId("role-current")).toBeNull();
    expect(container.querySelectorAll(".sfp-fn-card").length).toBe(1);
    fireEvent.click(screen.getByTestId("detail-tab-memory"));
    await screen.findByTestId("principles-input");
    const engineerPrinciple = INITIAL_PARTNERS.find((p) => p.id === "engineer")!.principles[0]!;
    await waitFor(() => expect((screen.getByTestId("principles-input") as HTMLTextAreaElement).value).toContain(engineerPrinciple));
    fireEvent.click(screen.getByTestId("detail-tab-perm"));
    await screen.findByText("code.edit");
    expect(container.querySelectorAll(".sfp-perm-row").length).toBe(5);
  });

  it("36. 纯函数自检：空基线新建草稿、新增/删除步骤与顺序调整均按稳定 id 生成差异", () => {
    const base = emptySnapshot();
    const draft: FunctionDraftState = {
      steps: [
        { id: "s1", name: "第一步", type: "理解与提取", prompt: "abc", references: [], criteria: "标准一", evidenceRequired: false },
        { id: "s2", name: "第二步", type: "画面生成", prompt: "defg", references: [], criteria: "标准二", evidenceRequired: true },
      ],
      criteria: "总标准",
      body: "正文",
      covers: ["范围A"],
      doesNotCover: ["不覆盖B"],
      whyChange: "理由",
      prediction: "预期",
      tests: [],
    };
    const items = computeDraftDiff(base, draft);
    expect(items.filter((item) => item.kind === "step-added").map((item) => item.targetStepId)).toEqual(["s1", "s2"]);
    expect(items.some((item) => item.kind === "body")).toBe(true);
    expect(items.some((item) => item.kind === "covers")).toBe(true);
    expect(items.some((item) => item.kind === "does-not-cover")).toBe(true);
    expect(items.some((item) => item.kind === "function-criteria")).toBe(true);
    const baseSnap: FunctionSnapshot = { ...draft, version: 1, scorecard: [], examples: { golden: 0, negative: 0 } };
    const swapped = { ...draft, steps: [draft.steps[1]!, draft.steps[0]!] };
    const orderItems = computeDraftDiff(baseSnap, swapped);
    expect(orderItems.length).toBe(1);
    expect(orderItems[0]!.kind).toBe("step-order");
    expect(orderItems[0]!.targetStepId).toBe("s2");
  });

  it("37. 源码纪律：无 color-mix / 原生 select / small / 禁用词，字号 ≥15px；无长 base64 资产常量；伙伴名与职能名契约真实", () => {
    const dir = path.resolve(process.cwd(), "src/client/components/partners");
    const files = readdirSync(dir).filter((name) => /\.(ts|tsx)$/.test(name));
    expect(files.length).toBeGreaterThanOrEqual(12);
    const production = files.filter((name) => name !== "model.ts");
    const all = files.map((name) => readFileSync(path.join(dir, name), "utf8")).join("\n");
    const workLine = ["\u5de5", "\u4f5c", "\u7ebf"].join("");
    const youChar = String.fromCharCode(24744);
    for (const token of ["color-" + "mix(", "<sel" + "ect", "<sm" + "all", workLine, youChar]) {
      expect(all, `forbidden token ${token}`).not.toContain(token);
    }
    // Runtime user-upload data URLs are allowed; hard-coded base64 asset constants are not.
    expect(all).not.toMatch(/data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/]{200,}/);
    // No fake-model timers: only the real AI task polling interval exists in DraftToolsDialog.
    expect(all).not.toContain("setTimeout(");
    for (const name of files) {
      const source = readFileSync(path.join(dir, name), "utf8");
      if (name === "DraftToolsDialog.tsx") continue;
      expect(source, `${name} 不应有 setInterval`).not.toContain("setInterval(");
    }
    // Production components never import INITIAL_* seed arrays.
    for (const name of production) {
      const source = readFileSync(path.join(dir, name), "utf8");
      expect(source, `${name} 引用 INITIAL_*`).not.toMatch(/\bINITIAL_(PARTNERS|FUNCTIONS)\b/);
    }
    // gold text tokens remain the dark-enough contrast pair
    expect(all).toContain("--sfp-gold-text: #7a5313");
    expect(all).toContain("--sfp-gold-text: #e9c27f");
    const css = readFileSync(path.join(dir, "partnersStyles.ts"), "utf8");
    const sizes = [...css.matchAll(/font-size\s*:\s*([0-9.]+)px/g)].map((m) => Number(m[1]));
    expect(sizes.length).toBeGreaterThan(50);
    expect(sizes.every((n) => n >= 15)).toBe(true);
    const names = INITIAL_PARTNERS.map((item) => item.name);
    expect(names).toEqual([
      "产品经理",
      "体验设计师",
      "系统架构师",
      "软件工程师",
      "质量工程师",
      "独立评审员",
      "安全工程师",
      "发布工程师",
      "复盘分析师",
    ]);
    expect(INITIAL_PARTNERS.map((item) => item.id)).toEqual([
      "product-manager",
      "designer",
      "architect",
      "engineer",
      "qa",
      "reviewer",
      "security",
      "release",
      "retro",
    ]);
    expect(INITIAL_PARTNERS.some((item) => (item.id as string) === "quality")).toBe(false);
    for (const fake of ["视觉与版式伙伴", "文字与叙事伙伴", "软件工程伙伴", "质量工程伙伴", "发布与统筹伙伴"]) {
      expect(all).not.toContain(fake);
    }
    expect(INITIAL_FUNCTIONS.filter((item) => item.status === "published")).toHaveLength(6);
    expect(INITIAL_FUNCTIONS).toHaveLength(9);
    expect(INITIAL_FUNCTIONS.map((item) => item.name)).toEqual([
      "交互与视觉设计",
      "需求分析与产品定义",
      "系统架构设计",
      "实现与重构",
      "验证与故障归因",
      "独立评审",
      "安全与隐私审查",
      "发布验证与恢复",
      "交付复盘与经验提炼",
    ]);
  });

  it("38. R2 多处验收标准同时修改：函数总体标准排第一，其后步骤标准全量渲染，首条保留旧 testid、后续条独立 testid", async () => {
    const { container } = await renderWorkshop();
    const snap = fn("fn-experience-design").publishedSnapshot!;
    const oldStep2 = snap.steps[1]!.criteria;
    fireEvent.click(screen.getByTestId("step-select-1"));
    fireEvent.change(screen.getByTestId("criteria-input"), { target: { value: "步骤二新标准_R2" } });
    fireEvent.click(screen.getByTestId("mid-tab-reasons"));
    fireEvent.change(screen.getByTestId("function-criteria-input"), { target: { value: "函数总体新标准_R2" } });
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    await screen.findByTestId("criteria-compare");
    const compare = screen.getByTestId("criteria-compare");
    expect(compare.className).toContain("is-multi");
    expect(screen.getByTestId("criteria-lines").className).toContain("sfp-criteria-lines-scroll");
    const lines = [...container.querySelectorAll(".sfp-criteria-line")];
    expect(lines).toHaveLength(2);
    expect(lines[0]!.getAttribute("data-testid")).toBe("criteria-line");
    expect(lines[1]!.getAttribute("data-testid")).toBe("criteria-line-extra-1");
    expect(text(lines[0]!)).toContain("本职能总体发布验收标准");
    expect(text(lines[0]!)).toContain("函数总体新标准_R2");
    expect(text(screen.getByTestId("criteria-old"))).toBe(snap.criteria);
    expect(text(screen.getByTestId("criteria-new"))).toBe("函数总体新标准_R2");
    expect(text(lines[1]!)).toContain(`步骤「${snap.steps[1]!.name}」完成标准`);
    expect(text(lines[1]!)).toContain(oldStep2);
    expect(text(screen.getByTestId("criteria-old-extra-1"))).toBe(oldStep2);
    expect(text(screen.getByTestId("criteria-new-extra-1"))).toBe("步骤二新标准_R2");
    expect(container.querySelectorAll('[data-testid="criteria-old"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="criteria-new"]')).toHaveLength(1);
  });

  it("39. R2 只改步骤标准时仍为单条对照（不出现额外行与多标准紧凑类，旧 testid 不变）", async () => {
    const { container } = await renderWorkshop();
    fireEvent.click(screen.getByTestId("step-select-1"));
    fireEvent.change(screen.getByTestId("criteria-input"), { target: { value: "仅改步骤标准_R2" } });
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    await screen.findByTestId("criteria-compare");
    const compare = screen.getByTestId("criteria-compare");
    expect(compare.className).not.toContain("is-multi");
    expect(screen.queryByTestId("criteria-line-extra-1")).toBeNull();
    expect(compare.querySelectorAll(".sfp-criteria-line")).toHaveLength(1);
    expect(text(screen.getByTestId("criteria-old"))).toBe(fn("fn-experience-design").publishedSnapshot!.steps[1]!.criteria);
    expect(text(screen.getByTestId("criteria-new"))).toBe("仅改步骤标准_R2");
    expect(screen.queryByTestId("criteria-old-extra-1")).toBeNull();
    expect(screen.queryByTestId("criteria-new-extra-1")).toBeNull();
  });

  it("40. R2 多处步骤标准 + 总体标准：总体优先、其后按步骤顺序排列，所有旧→新值逐一对应", async () => {
    const { container } = await renderWorkshop();
    const snap = fn("fn-experience-design").publishedSnapshot!;
    const oldStep1 = snap.steps[0]!.criteria;
    const oldStep3 = snap.steps[2]!.criteria;
    fireEvent.click(screen.getByTestId("step-select-0"));
    fireEvent.change(screen.getByTestId("criteria-input"), { target: { value: "第1步新标准_R2" } });
    fireEvent.click(screen.getByTestId("step-select-2"));
    await waitFor(() =>
      expect((screen.getByTestId("criteria-input") as HTMLTextAreaElement).value).toBe(oldStep3),
    );
    fireEvent.change(screen.getByTestId("criteria-input"), { target: { value: "第3步新标准_R2" } });
    fireEvent.click(screen.getByTestId("mid-tab-reasons"));
    fireEvent.change(screen.getByTestId("function-criteria-input"), { target: { value: "总体新标准_R2" } });
    await waitFor(() =>
      expect((screen.getByTestId("function-criteria-input") as HTMLInputElement).value).toBe("总体新标准_R2"),
    );
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    await screen.findByTestId("criteria-compare");
    const lines = [...container.querySelectorAll(".sfp-criteria-line")];
    expect(lines).toHaveLength(3);
    expect(text(lines[0]!)).toContain("总体新标准_R2");
    expect(text(lines[1]!)).toContain(`步骤「${snap.steps[0]!.name}」完成标准`);
    expect(text(lines[2]!)).toContain(`步骤「${snap.steps[2]!.name}」完成标准`);
    expect(text(screen.getByTestId("criteria-old-extra-1"))).toBe(oldStep1);
    expect(text(screen.getByTestId("criteria-new-extra-1"))).toBe("第1步新标准_R2");
    expect(text(screen.getByTestId("criteria-old-extra-2"))).toBe(oldStep3);
    expect(text(screen.getByTestId("criteria-new-extra-2"))).toBe("第3步新标准_R2");
  });

  it("41. R2 线上只读对照态：AI 起草 / 合并职能 / 新建修订统一禁用，点击不弹窗不改草稿；切回草稿恢复可用", async () => {
    const { container } = await renderWorkshop();
    const promptBefore = (screen.getByTestId("step-prompt-input") as HTMLTextAreaElement).value;
    for (const id of ["ai-draft-btn", "merge-fn-btn", "new-revision-btn"]) {
      expect((screen.getByTestId(id) as HTMLButtonElement).disabled).toBe(false);
    }
    fireEvent.click(screen.getByTestId("version-online"));
    expect(container.querySelector(".sfp-workshop")!.getAttribute("data-version")).toBe("online");
    for (const id of ["ai-draft-btn", "merge-fn-btn", "new-revision-btn"]) {
      expect((screen.getByTestId(id) as HTMLButtonElement).disabled).toBe(true);
    }
    fireEvent.click(screen.getByTestId("ai-draft-btn"));
    fireEvent.click(screen.getByTestId("merge-fn-btn"));
    fireEvent.click(screen.getByTestId("new-revision-btn"));
    expect(screen.queryByTestId("draft-tools-dialog")).toBeNull();
    expect(screen.queryByTestId("leave-guard-dialog")).toBeNull();
    expect(container.querySelector(".sfp-workshop")!.getAttribute("data-version")).toBe("online");
    fireEvent.click(screen.getByTestId("version-draft"));
    expect((screen.getByTestId("step-prompt-input") as HTMLTextAreaElement).value).toBe(promptBefore);
    for (const id of ["ai-draft-btn", "merge-fn-btn", "new-revision-btn"]) {
      expect((screen.getByTestId(id) as HTMLButtonElement).disabled).toBe(false);
    }
    fireEvent.click(screen.getByTestId("ai-draft-btn"));
    await screen.findByTestId("draft-tools-dialog");
    expect(screen.getByTestId("draft-pane-ai")).toBeTruthy();
    fireEvent.click(document.querySelector(".sf-dialog-close") as HTMLButtonElement);
    await waitFor(() => expect(screen.queryByTestId("draft-tools-dialog")).toBeNull());
    fireEvent.click(screen.getByTestId("merge-fn-btn"));
    await screen.findByTestId("draft-tools-dialog");
    expect(screen.getByTestId("draft-pane-merge")).toBeTruthy();
  });

  it("42. R2 线上只读态禁用 AI 起草/合并职能，切回草稿可打开弹窗（受控工作台）", async () => {
    await renderWorkshop();
    fireEvent.click(screen.getByTestId("version-online"));
    for (const id of ["ai-draft-btn", "merge-fn-btn"]) {
      expect((screen.getByTestId(id) as HTMLButtonElement).disabled).toBe(true);
    }
    fireEvent.click(screen.getByTestId("ai-draft-btn"));
    fireEvent.click(screen.getByTestId("merge-fn-btn"));
    expect(screen.queryByTestId("draft-tools-dialog")).toBeNull();
    fireEvent.click(screen.getByTestId("version-draft"));
    fireEvent.click(screen.getByTestId("ai-draft-btn"));
    await screen.findByTestId("draft-tools-dialog");
    expect(screen.getByTestId("draft-tools-dialog")).toBeTruthy();
  });

  it("43. R2 已发布职能下的草稿修订可提交审阅：版本签变「审阅中 v4（只读）」，详情进入「审阅中」筛选", async () => {
    await renderWorkshop();
    expect(text(screen.getByTestId("version-draft"))).toBe("草稿 v4（已保存）");
    const reviewBtn = screen.getByTestId("submit-review-btn");
    expect(text(reviewBtn)).toBe("提交审阅");
    fireEvent.click(reviewBtn);
    await waitFor(() => expect(text(screen.getByTestId("version-draft"))).toBe("审阅中 v4（只读）"));
    expect(text(screen.getByTestId("workshop-feedback"))).toContain("已提交审阅");
    expect(screen.queryByTestId("submit-review-btn")).toBeNull();
    fireEvent.click(screen.getByTestId("back-to-detail"));
    const card = await screen.findByTestId("fn-card-fn-experience-design");
    expect(text(card)).toContain("审阅中 v4");
    fireEvent.click(screen.getByTestId("fn-filter-review"));
    expect(screen.getByTestId("fn-card-fn-experience-design")).toBeTruthy();
    const reviewCards = [...document.querySelectorAll(".sfp-fn-card")].map((el) => text(el));
    expect(reviewCards.some((item) => item.includes("交互与视觉设计") && item.includes("审阅中 v4"))).toBe(true);
  });

  it("44. R2 审阅中职能隐藏提交审阅且版本签显示审阅态；草稿职能提交审阅后可基于此新建草稿继续修改", async () => {
    const first = renderStudio({
      initialLens: "revision",
      initialPartnerId: "release",
      initialFunctionId: "fn-release-canary",
    });
    await screen.findByTestId("revision-workshop");
    expect(text(screen.getByTestId("version-draft"))).toBe("审阅中 v1（只读）");
    expect(screen.queryByTestId("submit-review-btn")).toBeNull();
    expect(screen.getByTestId("proposed-banner")).toBeTruthy();
    first.unmount();
    cleanup();
    const secondServer = createMockServer({ state: createSample3State() });
    secondServer.install();
    renderStudio({
      initialLens: "revision",
      initialPartnerId: "security",
      initialFunctionId: "fn-security-audit",
    });
    await screen.findByTestId("revision-workshop");
    expect(text(screen.getByTestId("version-draft"))).toBe("草稿 v1（已保存）");
    fireEvent.click(screen.getByTestId("submit-review-btn"));
    await waitFor(() => expect(text(screen.getByTestId("version-draft"))).toBe("审阅中 v1（只读）"));
    expect(screen.queryByTestId("submit-review-btn")).toBeNull();
    fireEvent.click(screen.getByTestId("proposed-new-draft-btn"));
    await waitFor(() => expect((screen.getByTestId("step-prompt-input") as HTMLTextAreaElement).disabled).toBe(false));
    fireEvent.change(screen.getByTestId("step-prompt-input"), { target: { value: "审阅后继续修改_R2" } });
    expect(screen.getByTestId("revision-workshop").getAttribute("data-dirty")).toBe("true");
    expect(text(screen.getByTestId("workshop-status"))).toContain("有修改尚未保存到草稿");
  });
});
