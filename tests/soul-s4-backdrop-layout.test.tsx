// @vitest-environment jsdom
/**
 * IN-047 / IN-048: 10 unique role backdrops, light watercolor wash fallback,
 * local custom backdrop dialog/upload, truthful error handling and gate-layout
 * single-CTA / non-compressed rail checks.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CraftArt,
  LivePartnersPage,
  PARTNER_BACKDROP_PRESETS,
} from "../src/client/components/partners/index.ts";
import {
  FLAGSHIP_BACKDROP_FILE,
  ROLE_BACKDROP_FILE,
  backdropWashIndex,
  defaultBackdropFileFor,
  prepareBackdropUpload,
  readPartnerBackdrop,
  resolvePartnerBackdrop,
  savePartnerBackdrop,
} from "../src/client/components/partners/partnerBackdrop.ts";
import { findAllowedFinalAsset } from "../src/client/agent/home/portrait/assets/manifest.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { createMockServer } from "./soul-s4-fixtures.ts";
import type { PartnerDef } from "../src/client/components/partners/model.ts";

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

beforeEach(() => {
  localStorage.clear();
  clearSuperfishCache();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.stubGlobal("localStorage", new MemStorage());
});

function basePartner(overrides: Partial<PartnerDef> = {}): PartnerDef {
  return {
    id: "custom-bot",
    botId: "custom-bot",
    name: "自定义伙伴",
    craft: "不要显示的比喻",
    tagline: "负责一些事情",
    intro: "简介",
    focusLine: "",
    seal: "compass",
    art: { file: "r2-artwork-whale-v1.webp", position: "50% 50%", zoom: 1, alt: "" },
    defaultRole: "worker",
    principles: [],
    memory: { habit: [], preference: [], lesson: [] },
    permissions: [],
    roleKey: null,
    ...overrides,
  };
}

describe("IN-048 backdrop rules & IN-047 material-label cleanup", () => {
  it("01. 10 个真实角色映射 10 张互不相同的画片；未分配/自定义角色走浅色晕染（null 默认）", () => {
    const roles = Object.keys(ROLE_BACKDROP_FILE);
    expect(roles).toHaveLength(9);
    // The 9 real non-flagship roleKey literals from factory-preset (plus the
    // flagship with roleKey=null) are the only keys in the default table.
    expect([...roles].sort()).toEqual(
      [
        "product-manager",
        "designer",
        "architect",
        "engineer",
        "qa",
        "reviewer",
        "security",
        "release",
        "retro",
      ].sort(),
    );
    const files = [...Object.values(ROLE_BACKDROP_FILE), FLAGSHIP_BACKDROP_FILE];
    expect(new Set(files).size).toBe(10);
    expect(files).toHaveLength(10);
    // Every default artwork is an approved bright watercolor in the formal
    // FINAL_PORTRAIT_ALLOWED_ASSETS whitelist (never m3/m4 backgrounds).
    for (const file of files) {
      const entry = findAllowedFinalAsset(file);
      expect(entry, `${file} 必须在 FINAL_PORTRAIT_ALLOWED_ASSETS 白名单内`).toBeTruthy();
      expect(entry?.sourceType).toBe("owner-created");
      if (file.startsWith("c4-watercolor-")) {
        // The six new PM watercolors share one 1600x900 ui-illustration spec.
        expect(entry?.kind).toBe("ui-illustration");
        expect(entry?.width).toBe(1600);
        expect(entry?.height).toBe(900);
      }
    }
    // Deterministic mapping (no randomness): repeated calls return the same file.
    expect(defaultBackdropFileFor({ roleKey: "designer" })).toBe("r2-studio-seaside-bg.webp");
    expect(defaultBackdropFileFor({ roleKey: "designer" })).toBe("r2-studio-seaside-bg.webp");
    expect(defaultBackdropFileFor({ roleKey: "security" })).toBe("c4-watercolor-lighthouse.webp");
    expect(defaultBackdropFileFor({ roleKey: "release" })).toBe("c4-watercolor-sailboat.webp");
    expect(defaultBackdropFileFor({ roleKey: "retro" })).toBe("c4-watercolor-window-tea.webp");
    expect(defaultBackdropFileFor({ roleKey: "architect" })).toBe("c4-watercolor-arched-bridge.webp");
    expect(defaultBackdropFileFor({ roleKey: "engineer" })).toBe("c4-watercolor-workshop.webp");
    expect(defaultBackdropFileFor({ roleKey: "qa" })).toBe("c4-watercolor-field-notes.webp");
    expect(defaultBackdropFileFor({ roleKey: "reviewer" })).toBe("r2-still-life-artbook.webp");
    expect(defaultBackdropFileFor({ isFlagship: true, roleKey: null })).toBe("r2-artwork-whale-v2.webp");
    expect(defaultBackdropFileFor({ roleKey: null, isFlagship: false })).toBeNull();
    expect(defaultBackdropFileFor({ roleKey: "unknown-role" })).toBeNull();
    expect(defaultBackdropFileFor({ roleKey: "custom-product" })).toBeNull();
    // Every preset has a real-looking file name + plain visual label, no mystic labels.
    expect(PARTNER_BACKDROP_PRESETS).toHaveLength(10);
    expect(new Set(PARTNER_BACKDROP_PRESETS.map((preset) => preset.file)).size).toBe(10);
    expect(PARTNER_BACKDROP_PRESETS.map((preset) => preset.label)).toEqual([
      "晨雾蓝鲸",
      "晨光蓝鲸近景",
      "临海书桌",
      "书页静物",
      "晨雾石桥",
      "木作工坊",
      "笔记麦穗",
      "海港灯塔",
      "浅滩白帆",
      "窗台清茶",
    ]);
    for (const preset of PARTNER_BACKDROP_PRESETS) {
      expect(files).toContain(preset.file);
      expect(findAllowedFinalAsset(preset.file), `${preset.file} 必须在白名单内`).toBeTruthy();
      expect(preset.label).not.toMatch(/罗盘|调色盘|棱镜|手艺/);
      expect(preset.file).not.toMatch(/m3-home-bg|m4-onboarding/);
    }
  });

  it("02. 自定义伙伴：无 img + 浅色晕染底 class；未匹配角色绝不使用重复蓝鲸或旗舰皇冠", () => {
    const partner = basePartner();
    const resolved = resolvePartnerBackdrop({ botId: partner.botId, roleKey: partner.roleKey, isFlagship: false }, null);
    expect(resolved.layer).toBe("wash");
    expect(resolved.src).toBeNull();
    // Wash palette comes from a stable hash of botId only (never random, never
    // from a user-entered roleKey string).
    expect(resolved.washIndex).toBe(backdropWashIndex(partner.botId));
    expect(backdropWashIndex("bot_custom_alpha")).toBe(backdropWashIndex("bot_custom_alpha"));
    expect(resolvePartnerBackdrop({ botId: "bot_custom_alpha", roleKey: "custom-a" }, null).washIndex).toBe(
      resolvePartnerBackdrop({ botId: "bot_custom_alpha", roleKey: "custom-b" }, null).washIndex,
    );
    const indices = new Set(["bot_custom_alpha", "bot_custom_beta", "bot_custom_gamma", "bot_custom_delta"].map(backdropWashIndex));
    expect(indices.size).toBeGreaterThan(1);
    for (const index of indices) {
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(10);
    }
    // Unknown roleKey still resolves to the light wash layer, not the whale.
    const unknown = resolvePartnerBackdrop({ botId: "bot_custom_alpha", roleKey: "custom-role" }, null);
    expect(unknown.layer).toBe("wash");
    expect(unknown.src).toBeNull();
    const { container } = render(<CraftArt partner={partner} variant="band" showSeal={false} />);
    const art = container.querySelector(".sfp-art")!;
    expect(art.classList.contains("sfp-art-wash")).toBe(true);
    expect(art.getAttribute("data-backdrop-layer")).toBe("wash");
    expect(art.querySelector("img")).toBeNull();
    expect(container.querySelector(".sfp-art-craft")).toBeNull();
    expect(container.textContent).not.toContain("不要显示的比喻");
    const styles = readFileSync(
      path.resolve(process.cwd(), "src/client/components/partners/partnersStyles.ts"),
      "utf8",
    );
    expect(styles).not.toContain("#2b3139");
    expect(styles).not.toContain("rgba(12, 14, 18, 0.6)");
    expect(styles).toContain("#e8f1f6");
    for (let index = 0; index < 10; index += 1) {
      expect(styles).toContain(`.sfp-wash-${index} { --sfp-wash-a`);
    }
  });

  it("03. 水彩 img onError 自动回退浅色晕染；自定义 dataUrl 加载失败也回退；无裂图无黑底", () => {
    const designer = basePartner({
      id: "designer",
      botId: "bot_designer",
      name: "体验设计师",
      roleKey: "designer",
    });
    const { container, rerender } = render(<CraftArt partner={designer} variant="band" showSeal={false} />);
    let img = container.querySelector("img.sfp-art-img")!;
    expect(img.getAttribute("src")).toBe("/superfish/api/v3/final-assets/r2-studio-seaside-bg.webp");
    fireEvent.error(img);
    expect(container.querySelector("img.sfp-art-img")).toBeNull();
    let art = container.querySelector(".sfp-art")!;
    expect(art.classList.contains("sfp-art-wash")).toBe(true);
    expect(art.getAttribute("data-backdrop-layer")).toBe("wash");

    // A changed source resets the failure flag so a new choice gets a fresh try.
    rerender(<CraftArt partner={{ ...designer, botId: "bot_designer_2" }} variant="band" showSeal={false} />);
    img = container.querySelector("img.sfp-art-img")!;
    expect(img.getAttribute("src")).toContain("r2-studio-seaside-bg.webp");

    // Custom dataUrl image failure also falls back to the wash.
    rerender(
      <CraftArt
        partner={{ ...designer, botId: "bot_custom_bg", roleKey: null }}
        variant="band"
        showSeal={false}
      />,
    );
    savePartnerBackdrop("bot_custom_bg", { kind: "custom", dataUrl: "data:image/png;base64,AAAA" });
    rerender(
      <CraftArt
        partner={{ ...designer, botId: "bot_custom_bg", roleKey: null }}
        variant="band"
        showSeal={false}
      />,
    );
    const customImg = container.querySelector("img.sfp-art-img")!;
    expect(customImg.getAttribute("src")).toBe("data:image/png;base64,AAAA");
    fireEvent.error(customImg);
    art = container.querySelector(".sfp-art")!;
    expect(container.querySelector("img.sfp-art-img")).toBeNull();
    expect(art.classList.contains("sfp-art-wash")).toBe(true);
  });

  it("04. 换背景弹窗：选预置画片保存写入真实 botId 键、卡片立即换图；恢复默认清除键并回专属水彩", async () => {
    const { install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await screen.findByTestId("partner-card-wrap-designer");
    // Gallery cards show no decorative craft labels.
    expect(document.querySelectorAll(".sfp-art-craft").length).toBe(0);
    expect(document.body.textContent).not.toContain("调色盘与棱镜");
    expect(document.body.textContent).not.toContain("罗盘与航线图");

    fireEvent.click(screen.getByTestId("partner-bg-open-bot_designer"));
    const dialog = await screen.findByTestId("partner-backdrop-dialog");
    const presetButtons = [...dialog.querySelectorAll('[data-testid^="partner-bg-preset-"]')];
    expect(presetButtons).toHaveLength(10);
    expect(presetButtons.every((btn) => btn.querySelector("img, span.sfp-backdrop-thumb"))).toBe(true);
    fireEvent.click(screen.getByTestId("partner-bg-preset-0"));
    expect(screen.getByTestId("partner-bg-preset-0").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByTestId("partner-bg-save-btn"));
    await waitFor(() => expect(screen.queryByTestId("partner-backdrop-dialog")).toBeNull());
    expect(JSON.parse(localStorage.getItem("dsh-superfish:partner-bg:v1:bot_designer")!)).toEqual({
      kind: "preset",
      file: "r2-artwork-whale-v1.webp",
    });
    const card = screen.getByTestId("partner-card-wrap-designer");
    await waitFor(() => {
      const img = card.querySelector("img.sfp-art-img");
      expect(img?.getAttribute("src")).toBe("/superfish/api/v3/final-assets/r2-artwork-whale-v1.webp");
    });

    // Reopen from the card and restore the deterministic default.
    fireEvent.click(screen.getByTestId("partner-bg-open-bot_designer"));
    await screen.findByTestId("partner-backdrop-dialog");
    fireEvent.click(screen.getByTestId("partner-bg-restore-btn"));
    await waitFor(() => expect(screen.queryByTestId("partner-backdrop-dialog")).toBeNull());
    expect(localStorage.getItem("dsh-superfish:partner-bg:v1:bot_designer")).toBeNull();
    expect(card.querySelector("img.sfp-art-img")?.getAttribute("src")).toBe(
      "/superfish/api/v3/final-assets/r2-studio-seaside-bg.webp",
    );
    // Detail banner also has the same backdrop entry.
    fireEvent.click(screen.getByTestId("partner-open-designer"));
    await screen.findByTestId("lens-detail-view");
    expect(screen.getByTestId("partner-bg-open-bot_designer")).toBeTruthy();
    expect(screen.getByTestId("lens-detail-view").textContent).not.toContain("角色标识");
    expect(screen.getByTestId("lens-detail-view").textContent).not.toContain("手艺 ·");
  });

  it("05. localStorage 保存失败：role=alert 真实报错、弹窗保留、原背景不变；恢复成功后生效", async () => {
    const { install } = createMockServer();
    install();
    // Establish a baseline custom preset first.
    expect(savePartnerBackdrop("bot_designer", { kind: "preset", file: "r2-artwork-whale-v2.webp" })).toBeNull();
    const originalSetItem = localStorage.setItem.bind(localStorage);
    localStorage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await screen.findByTestId("partner-card-wrap-designer");
    const card = screen.getByTestId("partner-card-wrap-designer");
    expect(card.querySelector("img.sfp-art-img")?.getAttribute("src")).toContain("r2-artwork-whale-v2.webp");
    fireEvent.click(screen.getByTestId("partner-bg-open-bot_designer"));
    await screen.findByTestId("partner-backdrop-dialog");
    fireEvent.click(screen.getByTestId("partner-bg-preset-0"));
    fireEvent.click(screen.getByTestId("partner-bg-save-btn"));
    const alert = await screen.findByTestId("partner-bg-error");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("本机存储空间已满，未能保存这张背景图（原有背景保持不变）");
    expect(screen.getByTestId("partner-backdrop-dialog")).toBeTruthy();
    expect(readPartnerBackdrop("bot_designer")).toEqual({ kind: "preset", file: "r2-artwork-whale-v2.webp" });
    expect(card.querySelector("img.sfp-art-img")?.getAttribute("src")).toContain("r2-artwork-whale-v2.webp");

    localStorage.setItem = originalSetItem;
    fireEvent.click(screen.getByTestId("partner-bg-save-btn"));
    await waitFor(() => expect(screen.queryByTestId("partner-backdrop-dialog")).toBeNull());
    expect(readPartnerBackdrop("bot_designer")).toEqual({ kind: "preset", file: "r2-artwork-whale-v1.webp" });
    await waitFor(() =>
      expect(card.querySelector("img.sfp-art-img")?.getAttribute("src")).toContain("r2-artwork-whale-v1.webp"),
    );
  });

  it("06. 上传校验：非图片类型真实报错；合法图片按 960×400 缩放并以 WebP 质量 0.76/0.62 压缩", async () => {
    const bad = new File(["hello"], "note.txt", { type: "text/plain" });
    expect(await prepareBackdropUpload(bad)).toEqual({ ok: false, error: "请选择 PNG、JPG 或 WebP 图片" });

    const calls: Array<{ quality?: number }> = [];
    class FakeFileReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(): void {
        this.result = "data:image/png;base64,AAAA";
        this.onload?.();
      }
    }
    class FakeImage {
      naturalWidth = 1200;
      naturalHeight = 800;
      width = 0;
      height = 0;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        Promise.resolve().then(() => this.onload?.());
      }
    }
    vi.stubGlobal("FileReader", FakeFileReader as unknown as typeof FileReader);
    vi.stubGlobal("Image", FakeImage as unknown as typeof Image);
    const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function toDataURL(_type?: string, quality?: number) {
      calls.push({ quality });
      return "data:image/webp;base64,QUFBQQ==";
    } as typeof HTMLCanvasElement.prototype.toDataURL;
    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function getContext() {
      return { drawImage: vi.fn() } as unknown as CanvasRenderingContext2D;
    } as typeof HTMLCanvasElement.prototype.getContext;
    try {
      const good = new File(["png"], "photo.png", { type: "image/png" });
      const result = await prepareBackdropUpload(good);
      expect(result).toEqual({ ok: true, dataUrl: "data:image/webp;base64,QUFBQQ==" });
      expect(calls[0]?.quality).toBe(0.76);
    } finally {
      HTMLCanvasElement.prototype.toDataURL = originalToDataURL;
      HTMLCanvasElement.prototype.getContext = originalGetContext;
    }
  });

  it("07. IN-047 标签清理：卡片/详情无 craft 与 roleKey 英文 slug；伙伴详情无岗位三选；样式含亮色纸底与 24px 边距", async () => {
    const { install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await screen.findByTestId("partner-card-wrap-designer");
    expect(document.querySelector(".sfp-art-craft")).toBeNull();
    expect(document.body.textContent).not.toContain("手艺 ·");
    fireEvent.click(screen.getByTestId("partner-open-designer"));
    await screen.findByTestId("lens-detail-view");
    const detailText = screen.getByTestId("lens-detail-view").textContent ?? "";
    expect(detailText).not.toContain("角色标识");
    expect(detailText).not.toContain("手艺 ·");
    expect(detailText).not.toContain("经验设计师");
    expect(detailText).not.toContain("role_key");
    const styles = readFileSync(
      path.resolve(process.cwd(), "src/client/components/partners/partnersStyles.ts"),
      "utf8",
    );
    expect(styles).toMatch(/\.sfp-ws-versionbar\s*\{[^}]*padding-left:\s*24px[^}]*padding-right:\s*24px/);
    expect(styles).toMatch(/\.sfp-ws-body\s*\{[^}]*padding:\s*10px 24px 8px/);
    expect(styles).toMatch(/\.sfp-ws-body-content\s*>\s*\.sfp-ws-rail\s*\{[^}]*width:\s*292px[^}]*min-width:\s*292px/);
    expect(styles).not.toMatch(/\[data-gate-open="true"\][^{]*\{[^}]*grid-template-columns/);
    // The gallery "换背景" pill moved to the empty top-left corner so it keeps
    // clear of the avatar ring at the right/bottom of the band.
    expect(styles).toMatch(/\.sfp-gallery-backdrop-btn\s*\{[^}]*top:\s*10px[^}]*left:\s*12px/);
    expect(styles).not.toContain(".sfp-gallery-backdrop-btn { position: absolute; top: 8px; right: 8px;");
  });

  it("08. IN-048 人门唯一主按钮：展开确认面板时仅 dock 有「确认签字发布」，面板内只有次按钮；再改改后恢复提交入口", async () => {
    const { install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    fireEvent.click(await screen.findByTestId("partner-rev-designer"));
    await screen.findByTestId("revision-workshop");
    const dock = screen.getByTestId("workshop-dock");
    expect((screen.getByTestId("submit-publish-btn") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    const gate = await screen.findByTestId("publish-gate");
    // Gate panel only carries the secondary "再改改" button; no duplicate primary.
    const gateButtons = within(gate).getAllByRole("button");
    expect(gateButtons).toHaveLength(1);
    expect(gateButtons[0]!.getAttribute("data-testid")).toBe("gate-edit-more");
    expect(gate.textContent).not.toContain("确认由我批准发布");
    // Exactly one confirm-publish main button on screen, inside the fixed dock.
    const confirmButtons = screen.getAllByRole("button", { name: /确认.*发布/ });
    expect(confirmButtons).toHaveLength(1);
    expect(dock.contains(confirmButtons[0]!)).toBe(true);
    expect(confirmButtons[0]!.getAttribute("data-testid")).toBe("gate-approve");
    expect(confirmButtons[0]!.textContent).toBe("确认签字发布");
    expect(screen.queryByTestId("submit-publish-btn")).toBeNull();
    // Left rail stays at its fixed width class/grid rule; no squeeze rule is toggled.
    const body = document.querySelector(".sfp-ws-body-content")!;
    expect(body.querySelector(".sfp-ws-rail")).toBeTruthy();
    fireEvent.click(screen.getByTestId("gate-edit-more"));
    await waitFor(() => expect(screen.queryByTestId("publish-gate")).toBeNull());
    expect(screen.getByTestId("submit-publish-btn")).toBeTruthy();
    expect(screen.queryByTestId("gate-approve")).toBeNull();
  });

  it("09. 键盘焦点：人门展开后 Tab/Shift+Tab 在面板「再改改」与 dock 唯一确认按钮间循环，不落到 BODY；关闭归还主按钮", async () => {
    const { install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    fireEvent.click(await screen.findByTestId("partner-rev-designer"));
    await screen.findByTestId("revision-workshop");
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
  });

  it("10. 换背景上传：可见按钮真正触发 file input.click()，change→预览→保存写入 custom 并更新卡片", async () => {
    const { install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await screen.findByTestId("partner-card-wrap-designer");
    fireEvent.click(screen.getByTestId("partner-bg-open-bot_designer"));
    await screen.findByTestId("partner-backdrop-dialog");
    const uploadBtn = screen.getByRole("button", { name: /选择本地图片/ }) as HTMLButtonElement;
    expect(uploadBtn.disabled).toBe(false);
    const input = screen.getByTestId("partner-bg-file-input") as HTMLInputElement;
    expect(input.getAttribute("aria-label")).toBe("上传背景图片");
    expect(input.getAttribute("type")).toBe("file");
    expect(input.getAttribute("accept")).toBe("image/png,image/jpeg,image/webp");
    // Old code had only the 1px opacity:0 input (a dead upload entry): clicking
    // the visible trigger must actually call this input's .click().
    const clickSpy = vi.spyOn(HTMLInputElement.prototype, "click");
    fireEvent.click(uploadBtn);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(clickSpy.mock.instances[0]).toBe(input);
    clickSpy.mockRestore();

    const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;
    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    class FakeFileReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(): void {
        this.result = "data:image/png;base64,AAAA";
        this.onload?.();
      }
    }
    class FakeImage {
      naturalWidth = 1200;
      naturalHeight = 800;
      width = 0;
      height = 0;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        Promise.resolve().then(() => this.onload?.());
      }
    }
    vi.stubGlobal("FileReader", FakeFileReader as unknown as typeof FileReader);
    vi.stubGlobal("Image", FakeImage as unknown as typeof Image);
    HTMLCanvasElement.prototype.toDataURL = function toDataURL(): string {
      return "data:image/webp;base64,QUFBQQ==";
    } as typeof HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.getContext = function getContext() {
      return { drawImage: vi.fn() } as unknown as CanvasRenderingContext2D;
    } as typeof HTMLCanvasElement.prototype.getContext;
    try {
      const file = new File(["png"], "bg.png", { type: "image/png" });
      fireEvent.change(input, { target: { files: [file] } });
      const preview = await screen.findByTestId("partner-bg-custom-preview");
      expect(preview.getAttribute("src")).toBe("data:image/webp;base64,QUFBQQ==");
      expect(screen.getByTestId("partner-bg-notice").textContent).toContain("图片已在本机压缩好");
      fireEvent.click(screen.getByTestId("partner-bg-save-btn"));
      await waitFor(() => expect(screen.queryByTestId("partner-backdrop-dialog")).toBeNull());
      expect(readPartnerBackdrop("bot_designer")).toEqual({
        kind: "custom",
        dataUrl: "data:image/webp;base64,QUFBQQ==",
      });
      const card = screen.getByTestId("partner-card-wrap-designer");
      await waitFor(() =>
        expect(card.querySelector("img.sfp-art-img")?.getAttribute("src")).toBe("data:image/webp;base64,QUFBQQ=="),
      );
    } finally {
      HTMLCanvasElement.prototype.toDataURL = originalToDataURL;
      HTMLCanvasElement.prototype.getContext = originalGetContext;
    }
  });

  it("11. 换背景弹窗键盘：Tab 能到达底部保存/恢复/上传按钮并完整循环，Shift+Tab 反向回绕，Esc 归还触发按钮", async () => {
    const { install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await screen.findByTestId("partner-card-wrap-designer");
    const trigger = screen.getByTestId("partner-bg-open-bot_designer") as HTMLButtonElement;
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = await screen.findByTestId("partner-backdrop-dialog");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("partner-bg-preset-0")));
    fireEvent.click(screen.getByTestId("partner-bg-preset-0"));
    expect((screen.getByTestId("partner-bg-save-btn") as HTMLButtonElement).disabled).toBe(false);
    const focusables = [
      ...dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ].filter((el) => el.tabIndex >= 0 && el.getAttribute("aria-hidden") !== "true");
    const focusableIds = focusables.map(
      (el) => el.getAttribute("data-testid") ?? el.className,
    );
    expect(focusableIds).toEqual(
      expect.arrayContaining([
        "partner-bg-upload-btn",
        "partner-bg-restore-btn",
        "partner-bg-cancel-btn",
        "partner-bg-save-btn",
      ]),
    );
    // The invisible 1px file input must not be in the Tab ring.
    expect(focusableIds).not.toContain("partner-bg-file-input");
    const walked: string[] = [];
    for (let i = 0; i < focusables.length + 4; i += 1) {
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Tab" });
      const active = document.activeElement as HTMLElement;
      expect(active).not.toBe(document.body);
      expect(dialog.contains(active)).toBe(true);
      walked.push(active.getAttribute("data-testid") ?? active.className);
    }
    expect(walked).toContain("partner-bg-upload-btn");
    expect(walked).toContain("partner-bg-restore-btn");
    expect(walked).toContain("partner-bg-cancel-btn");
    expect(walked).toContain("partner-bg-save-btn");
    expect(new Set(walked).size).toBe(focusables.length);
    // Reverse wrap from the first focusable (header close) lands on the last
    // footer action (save), and forward Tab from save wraps back to the first.
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    first.focus();
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("partner-backdrop-dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("12. PREDICTION_REQUIRED 人门错误态：Tab 动态覆盖「去填写预期效果」，且 dock 只剩人门确认一个 primary", async () => {
    const { install } = createMockServer({
      publishFail: {
        status: 400,
        code: "PREDICTION_REQUIRED",
        message: "提交发布申请前必须填写非空的预期效果",
      },
    });
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    fireEvent.click(await screen.findByTestId("partner-rev-designer"));
    await screen.findByTestId("revision-workshop");
    const dock = screen.getByTestId("workshop-dock");
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    await screen.findByTestId("publish-gate");
    // Only the gate confirm button is solid primary; submit-review is a
    // secondary action and disabled while the gate is open.
    const primaryInDock = [...dock.querySelectorAll<HTMLElement>('[data-variant="primary"]')];
    expect(primaryInDock.map((el) => el.getAttribute("data-testid"))).toEqual(["gate-approve"]);
    const review = screen.getByTestId("submit-review-btn") as HTMLButtonElement;
    expect(review.getAttribute("data-variant")).toBe("secondary");
    expect(review.disabled).toBe(true);
    fireEvent.click(screen.getByTestId("gate-approve"));
    await screen.findByTestId("publish-error");
    expect(screen.getByTestId("publish-error-code").textContent).toBe("PREDICTION_REQUIRED");
    const edit = screen.getByTestId("gate-edit-more") as HTMLButtonElement;
    const fix = screen.getByTestId("publish-error-fix-prediction") as HTMLButtonElement;
    const approve = screen.getByTestId("gate-approve") as HTMLButtonElement;
    await waitFor(() => expect([edit, fix, approve]).toContain(document.activeElement));
    const seen = new Set<string>();
    for (let i = 0; i < 9; i += 1) {
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Tab" });
      expect([edit, fix, approve]).toContain(document.activeElement);
      seen.add((document.activeElement as HTMLElement).getAttribute("data-testid") ?? "");
    }
    expect(seen).toEqual(new Set(["gate-edit-more", "publish-error-fix-prediction", "gate-approve"]));
    for (let i = 0; i < 9; i += 1) {
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Tab", shiftKey: true });
      expect([edit, fix, approve]).toContain(document.activeElement);
    }
    fireEvent.click(fix);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("prediction-input")));
    expect(screen.queryByTestId("publish-gate")).toBeNull();
  });
});
