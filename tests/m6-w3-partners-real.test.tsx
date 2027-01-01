// @vitest-environment jsdom
/**
 * m6 W3 正式发版回归（S4 真数据版）：
 * 真实伙伴头像入卡角（白环底座 + 真实 botId 的本地 saveAvatar 优先）+
 * 职能修订工作台三段页签减负 + 真实 FunctionDraftEditor 人门/接口守恒 + 真实伙伴页源码守卫。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LivePartnersPage } from "../src/client/components/partners/index.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { readAvatar, saveAvatar } from "../src/client/pages/bots/avatar.ts";
import { attachDraftToDesign, callsOf, createMockServer } from "./soul-s4-fixtures.ts";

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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.stubGlobal("localStorage", new MemStorage());
});

beforeEach(() => {
  localStorage.clear();
  clearSuperfishCache();
});

const noop = (): void => undefined;
const text = (el: Element | null): string => (el ? el.textContent || "" : "");
const FAKE_NAMES = ["视觉与版式伙伴", "文字与叙事伙伴", "软件工程伙伴", "质量工程伙伴", "发布与统筹伙伴"];

async function openDesignerRevision(): Promise<void> {
  fireEvent.click(await screen.findByTestId("partner-rev-designer"));
  await screen.findByTestId("revision-workshop");
}

describe("m6 W3 伙伴真实头像与职能修订工作台减负（真实接口版）", () => {
  it("01. 画廊：接口返回的真实伙伴名 + 旗舰「总控统筹与交付」，卡角是真实头像（白环底座），优先读真实 botId 的本地 saveAvatar", async () => {
    const { install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await screen.findByTestId("partner-card-wrap-designer");
    const names = [...document.querySelectorAll(".sfp-card-name")].map((el) => text(el).trim());
    expect(names).toContain("体验设计师");
    expect(names).toContain("测试专用工程师乙");
    expect(names).not.toContain("退休老伙伴");
    for (const fake of FAKE_NAMES) expect(document.body.textContent).not.toContain(fake);
    expect(text(screen.getByTestId("flagship-function"))).toContain("总控统筹与交付");
    expect(screen.getByTestId("she-avatar").querySelector("img.sfp-she-avatar-img")).toBeTruthy();

    // Real DiverPortrait avatar in the card corner with white ring base.
    const avatars = [...document.querySelectorAll(".sfp-card-avatar")];
    expect(avatars.length).toBeGreaterThanOrEqual(2);
    for (const avatar of avatars) {
      expect(avatar.classList.contains("sfp-avatar-ring")).toBe(true);
      expect(avatar.getAttribute("style") || "").toContain("--sfp-avatar-size: 68px");
      expect(avatar.querySelector("svg.sf-crew-diver, .folio-actor")).toBeTruthy();
    }
    expect(document.querySelectorAll(".sfp-art-seal").length).toBe(0);
    const designer = screen.getByTestId("partner-avatar-designer");
    expect(designer.getAttribute("data-avatar-source")).toBe("role-default");
    const defaultMarkup = designer.innerHTML;

    // Saved local avatar uses the real botId key and wins over role default.
    expect(saveAvatar("bot_designer", 2)).toBeNull();
    expect(readAvatar("bot_designer")).toBe(2);
    render(<LivePartnersPage onOpenSheHome={noop} />);
    const local = screen.getAllByTestId("partner-avatar-designer")[0]!;
    expect(local.getAttribute("data-avatar-source")).toBe("local");
    expect(local.innerHTML).not.toBe(defaultMarkup);
    expect(saveAvatar("bot_designer", null)).toBeNull();
  });

  it("02. 详情：头像位于横幅视觉主位，更换头像弹窗列 15 款内置涂装、保存写入真实 botId 并如实提示本机生效", async () => {
    const { install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    fireEvent.click(await screen.findByTestId("partner-open-designer"));
    const bannerAvatar = await screen.findByTestId("partner-detail-avatar-designer");
    expect(bannerAvatar.classList.contains("sfp-avatar-ring")).toBe(true);
    expect(bannerAvatar.classList.contains("sfp-banner-avatar")).toBe(true);
    expect(text(screen.getByTestId("banner-function-fn-design"))).toContain("交互与视觉设计");

    fireEvent.click(screen.getByTestId("change-avatar-btn"));
    const dialog = await screen.findByTestId("partner-avatar-dialog");
    expect(document.body.contains(dialog)).toBe(true);
    const choices = [...dialog.querySelectorAll('[data-testid^="avatar-choice-"]')];
    expect(choices).toHaveLength(15);
    expect(choices.every((choice) => choice.querySelector("svg.sf-crew-diver, .folio-actor"))).toBe(true);
    fireEvent.click(screen.getByTestId("avatar-choice-3"));
    expect(readAvatar("bot_designer")).toBe(3);
    expect(localStorage.getItem("dsh-superfish:avatar:v1:bot_designer")).toBe("3");
    expect(text(screen.getByTestId("avatar-save-notice"))).toContain("头像已保存在本机");
    expect(screen.getByTestId("partner-detail-avatar-designer").getAttribute("data-avatar-source")).toBe("local");

    fireEvent.click(screen.getByTestId("avatar-restore-auto-btn"));
    expect(readAvatar("bot_designer")).toBeNull();
    expect(text(screen.getByTestId("avatar-save-notice"))).toContain("已恢复按角色自动头像");
    expect(screen.getByTestId("partner-detail-avatar-designer").getAttribute("data-avatar-source")).toBe("role-default");
    fireEvent.click(screen.getByTestId("avatar-editor-close-btn"));
    expect(screen.queryByTestId("partner-avatar-dialog")).toBeNull();
  });

  it("03. 工作台：默认「步骤与内容」两栏、步骤高级设置默认收起、底栏精简、回滚在「测试与差异」历史行内且需理由", async () => {
    const { state, install } = createMockServer();
    attachDraftToDesign(state);
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerRevision();
    expect(screen.getByTestId("main-tab-content").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("main-tab-tests")).toBeTruthy();
    expect(screen.getByTestId("main-tab-review")).toBeTruthy();
    expect(document.querySelector(".sfp-middle-tabs")).toBeNull();
    const rail = screen.getByTestId("steps-rail");
    // The old「其他内容」block no longer steals height from the step list; the
    // content tabs live in the canvas tab strip (steps / body / reasons).
    expect(within(rail).queryByTestId("mid-tab-body")).toBeNull();
    const canvas = screen.getByTestId("edit-canvas");
    expect(within(canvas).getByTestId("mid-tab-steps")).toBeTruthy();
    expect(within(canvas).getByTestId("mid-tab-body")).toBeTruthy();
    expect(within(canvas).getByTestId("mid-tab-reasons")).toBeTruthy();
    expect(screen.getByTestId("edit-canvas")).toBeTruthy();
    expect(document.querySelector(".sfp-ws-body-content")).toBeTruthy();

    const advanced = screen.getByTestId("step-advanced") as HTMLDetailsElement;
    expect(advanced.tagName).toBe("DETAILS");
    expect(advanced.hasAttribute("open")).toBe(false);
    expect(within(advanced).getByTestId("evidence-required-checkbox")).toBeTruthy();
    expect(within(advanced).getByTestId("template-understand")).toBeTruthy();
    expect(advanced.textContent).toContain("步骤设置（记录与写法提示）");
    // Old fake persisted fields are gone; only writing templates persist into instruction.
    expect(within(advanced).queryByTestId("step-type-理解与提取")).toBeNull();
    expect(untilNoRefChips(advanced)).toBe(true);

    const addButton = screen.getByTestId("step-add");
    expect(addButton.querySelector("svg")).toBeTruthy();
    expect(text(addButton)).toBe("加一步");
    expect(text(addButton)).not.toContain("+");

    const dock = screen.getByTestId("workshop-dock");
    expect(dock.querySelector('[data-testid="rollback-btn"]')).toBeNull();
    expect(dock.querySelector('.sfp-dock-left [data-testid="discard-btn"]')).toBeTruthy();
    expect(dock.querySelector('.sfp-dock-actions [data-testid="save-draft-btn"]')).toBeTruthy();
    expect(dock.querySelector('.sfp-dock-actions [data-testid="submit-publish-btn"]')).toBeTruthy();
    expect(dock.querySelectorAll(".sfp-dock-actions .sf-ui-btn").length).toBeLessThanOrEqual(3);
    expect(screen.getByTestId("ai-honest-note").textContent).toContain("真实后台任务");
    expect(screen.getByTestId("regression-mode-note").textContent).toContain("真实记分卡");
    // No sandbox regression toggle.
    expect(document.getElementById("sfp-regression-switch")).toBeNull();

    fireEvent.click(screen.getByTestId("main-tab-tests"));
    const versionHistory = screen.getByTestId("version-history");
    const rollback = within(versionHistory).getByTestId("rollback-btn");
    expect(text(rollback)).toBe("回滚线上到 v2");
    expect(screen.queryByTestId("rollback-strip")).toBeNull();
    fireEvent.click(rollback);
    expect(text(screen.getByTestId("rollback-strip"))).toContain("确认将线上职能回退到 v2");
    expect(screen.getByTestId("rollback-reason-input")).toBeTruthy();
    fireEvent.click(screen.getByTestId("rollback-cancel"));
    expect(screen.queryByTestId("rollback-strip")).toBeNull();
    // Confirm without touching reason still uses the prefilled honest default.
    fireEvent.click(rollback);
    fireEvent.click(screen.getByTestId("rollback-confirm"));
    await waitFor(() => expect(text(screen.getByTestId("workshop-feedback"))).toContain("已回滚线上到 v2"));
    expect(callsOf(state, "POST", "/functions/fn-design/rollback", true)).toHaveLength(1);

    // Preflight panel: multi-criteria old -> new full text + real metrics.
    fireEvent.click(screen.getByTestId("main-tab-review"));
    const preflight = screen.getByTestId("preflight-panel");
    // After rollback to v2 the open draft is mapped against the v2 baseline,
    // so its two steps pair 1:1 with the live steps (old and new values are
    // both non-empty) and only three real criteria changes remain: overall +
    // the two edited step standards. No phantom empty->new / old->empty rows.
    expect(text(screen.getByTestId("preflight-state"))).toContain("验收标准变更 3 处");
    expect(screen.queryByText(/新增步骤「/)).toBeNull();
    expect(screen.queryByText(/已删除步骤「/)).toBeNull();
    // After rolling back the live line to v2, the baseline is v2 (25% cap).
    expect(text(screen.getByTestId("preflight-criteria-old-0"))).toBe("暖色面积占比 ≤ 25%");
    expect(text(screen.getByTestId("preflight-criteria-new-0"))).toBe("草稿总体标准：暖色面积 ≤ 12%");
    expect(text(screen.getByTestId("preflight-criteria-old-1"))).toBe("海雾明度差 ≤ 15%，暖色面积占比 ≤ 20%");
    expect(text(screen.getByTestId("preflight-criteria-new-1"))).toBe("新步骤标准：暖色面积 ≤ 12%");
    expect(text(screen.getByTestId("preflight-criteria-old-2"))).toBe("远景与海雾交界没有脏灰");
    expect(text(screen.getByTestId("preflight-criteria-new-2"))).toBe("新远景标准：交界无脏灰");
    expect(text(screen.getByTestId("preflight-metrics"))).toContain("2 步");
    expect(text(screen.getByTestId("preflight-hints"))).toContain("手动登记");
    expect(preflight.textContent).toContain("风险与未测试提示");
  });

  it("04. criteria 发布人门：未点确认不发布，逐条旧→新全文对照，确认后才真实发布 v4", async () => {
    const { state, install } = createMockServer();
    attachDraftToDesign(state);
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerRevision();
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    const gate = await screen.findByTestId("publish-gate");
    expect(text(gate)).toContain("验收标准变更 · 需你签字确认");
    expect(text(screen.getByTestId("criteria-old"))).toBe("海雾明度差 ≤ 15%，暖色面积占比 ≤ 20%");
    expect(text(screen.getByTestId("criteria-new"))).toBe("草稿总体标准：暖色面积 ≤ 12%");
    expect(text(screen.getByTestId("criteria-old-extra-1"))).toBe("海雾明度差 ≤ 15%，暖色面积占比 ≤ 20%");
    expect(text(screen.getByTestId("criteria-new-extra-1"))).toBe("新步骤标准：暖色面积 ≤ 12%");
    expect(text(screen.getByTestId("criteria-old-extra-2"))).toBe("远景与海雾交界没有脏灰");
    expect(text(screen.getByTestId("criteria-new-extra-2"))).toBe("新远景标准：交界无脏灰");
    expect(state.details["fn-design"]!.currentRevisionId).toBe("rev-design-3");
    fireEvent.click(screen.getByTestId("gate-edit-more"));
    expect(screen.queryByTestId("publish-gate")).toBeNull();
    expect(screen.getByTestId("version-draft").textContent).toContain("草稿 v4");

    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    await screen.findByTestId("publish-gate");
    fireEvent.click(screen.getByTestId("gate-approve"));
    await waitFor(() => expect(screen.getByTestId("workshop-feedback").textContent).toContain("已发布 v4"));
    expect(screen.queryByTestId("publish-gate")).toBeNull();
    expect(state.details["fn-design"]!.currentRevisionId).toBe("rev-design-4");
    expect(screen.getByTestId("version-online").textContent).toContain("线上 v4");
  });

  it("06. 真实伙伴页旧壳只读回归仍在：DiverPortrait + useAvatar 真实数据驱动，明亮高饱和配色覆盖（浅色/暗色）", () => {
    const root = process.cwd();
    const index = readFileSync(path.resolve(root, "src/client/stage-n1/partner-bot/index.tsx"), "utf8");
    const sections = readFileSync(path.resolve(root, "src/client/stage-n1/partner-bot/sections.tsx"), "utf8");
    const galleryStyle = readFileSync(path.resolve(root, "src/client/stage-n1/partner-bot/galleryStyle.ts"), "utf8");
    const styles = readFileSync(path.resolve(root, "src/client/stage-n1/partner-bot/styles.ts"), "utf8");
    expect(sections).toContain("DiverPortrait");
    expect(sections).toContain("useAvatar(bot.botId)");
    expect(sections).toContain("AvatarPicker");
    expect(index).toContain("client.listBotSummaries()");
    expect(index).toContain("client.getBotDetail(botId)");
    expect(index).not.toContain("视觉与版式伙伴");
    for (const hex of ["#F3F7FF", "#EAF1FF", "#FFFFFF", "#0B63F6", "#0956D6", "#101B33", "#34476B", "#0B1326", "#14203B"]) {
      expect(galleryStyle + styles, `missing bright colour ${hex}`).toContain(hex);
    }
    expect(galleryStyle).not.toContain("color-mix(");
    expect(index).not.toContain("工作线");
    expect(sections).not.toContain("工作线");
  });
});

function untilNoRefChips(scope: HTMLElement): boolean {
  return scope.querySelectorAll('[data-testid^="ref-chip-"]').length === 0;
}
